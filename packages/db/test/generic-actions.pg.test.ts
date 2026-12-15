// REAL POSTGRES: migration 0024 (LEV-012 S1; ADR-006 §2.1, §2.6, §2.7; ADR-007 §2.1, §2.8;
// docs/lev-012/spec.md §3.2). Two tenants, two sites, both without a parent org.
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  MIGRATIONS_FOLDER,
  actionEvents,
  actions,
  jobs,
  publishAttempts,
  verificationResults,
  withOrg,
} from "../src/index.js";
import {
  T0,
  type Tenant,
  action,
  authorize,
  hex,
  queue,
  tenant,
  workflow,
} from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("generic actions, execution mode and evidence level (0024, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 9, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A generic action row; `over` replaces any column. */
  const generic = (k: "A" | "B", over: Record<string, unknown> = {}) => {
    const key = `g${String(++n)}`;
    return {
      orgId: ten[k].org,
      type: "http.request",
      agentId: ten[k].agent,
      idempotencyKey: key,
      fingerprint: hex(key),
      targetKind: "generic",
      executionMode: "delegated",
      snapshotSchema: "levyrail.action.v1",
      snapshotHash: hex(`snap:${key}`),
      expiresAt: new Date(T0.getTime() + 3_600_000),
      ...over,
    };
  };
  const insertGeneric = (k: "A" | "B", over: Record<string, unknown> = {}) =>
    withOrg(app, ten[k].org, (tx) => tx.insert(actions).values(generic(k, over)).returning());
  const cmsAction = (k: "A" | "B") =>
    withOrg(app, ten[k].org, async (tx) => {
      const key = `c${String(++n)}`;
      return action(tx, ten[k], await workflow(tx, ten[k], key), key);
    });
  const event = (
    k: "A" | "B",
    actionId: string,
    axis: string,
    from: string,
    to: string,
    over: Record<string, unknown> = {},
  ) =>
    withOrg(axis === "verification" ? pgx.admin : app, ten[k].org, (tx) =>
      tx.insert(actionEvents).values({
        orgId: ten[k].org,
        actionId,
        axis,
        fromStatus: from,
        toStatus: to,
        actorKind: "system",
        source: "dispatch",
        occurredAt: T0,
        ...over,
      }),
    );
  const read = async (id: string) => {
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, id));
    if (a === undefined) throw new Error("action not found");
    return a;
  };
  /**
   * One verifier run as the worker records it: result rows of a verify job and the event that
   * cites them, in one transaction (0015 checks the evidence at commit).
   */
  const verifyJob = new Map<string, string>();
  const verification = (
    k: "A" | "B",
    actionId: string,
    from: string,
    to: string,
    results: readonly (readonly [check: string, result: string])[],
  ) =>
    withOrg(pgx.admin, ten[k].org, async (tx) => {
      let job = verifyJob.get(actionId);
      if (job === undefined) {
        const [j] = await tx
          .insert(jobs)
          .values({ orgId: ten[k].org, kind: "verify", actionId, runAfter: T0 })
          .returning({ id: jobs.id });
        if (j === undefined) throw new Error("no job");
        job = j.id;
        verifyJob.set(actionId, job);
      }
      const rows = await tx
        .insert(verificationResults)
        .values(
          results.map(([check, result]) => ({
            orgId: ten[k].org,
            actionId,
            jobId: job,
            check,
            result,
            addressClass: check === "public_url" && result === "pass" ? "public" : null,
            evidence: { test: true },
            checkedAt: T0,
          })),
        )
        .returning({ id: verificationResults.id });
      await tx.insert(actionEvents).values({
        orgId: ten[k].org,
        actionId,
        axis: "verification",
        fromStatus: from,
        toStatus: to,
        actorKind: "system",
        source: "verifier",
        data: { results: rows.map((r) => r.id) },
        occurredAt: T0,
      });
    });
  const PASS = [
    ["rest_readback", "pass"],
    ["public_url", "pass"],
  ] as const;
  /** An authorized, queued cms_post action that has started dispatching. */
  const dispatching = async (k: "A" | "B") => {
    const a = await cmsAction(k);
    await withOrg(app, ten[k].org, async (tx) => {
      await authorize(tx, ten[k], a);
      await queue(tx, ten[k], a);
    });
    await event(k, a.id, "execution", "QUEUED", "DISPATCHING");
    return a;
  };

  it("a type is checked by format only: no list of names in the database", async () => {
    for (const type of ["social.post", "custom.x", "http.request", "cms.publish_post"])
      expect((await insertGeneric("A", { type }))[0]?.type).toBe(type);
    const long = `${"a".repeat(33)}.x`;
    for (const type of ["Publish", "cms.", ".x", "a.b.c", "cms publish", "cms.Publish", long, ""])
      await expectDbError(insertGeneric("A", { type }), /actions_type_format/);
    const names = (
      await queryRows<{ conname: string }>(
        pgx.admin,
        sql`select conname from pg_constraint
            where conrelid in ('actions'::regclass, 'verification_results'::regclass)`,
      )
    ).map((r) => r.conname);
    expect(names).toContain("actions_type_format");
    expect(names).toContain("verification_results_check_format");
    expect(names).not.toContain("actions_type_known");
    expect(names).not.toContain("verification_results_check_known");
  });

  it("the default row is still a managed cms_post action (existing inserts are unchanged)", async () => {
    const a = await read((await cmsAction("A")).id);
    expect([a.targetKind, a.executionMode, a.evidenceLevel]).toEqual(["cms_post", "managed", null]);
  });

  it("target shape: generic carries no CMS column; cms_post carries all five and is managed", async () => {
    const t = ten.A;
    const w = await withOrg(app, t.org, (tx) => workflow(tx, t, `w${String(++n)}`));
    const cms = {
      workflowId: w.id,
      siteId: t.site,
      postId: w.postId,
      draftVersion: "2027-03-04T09:00:00",
      sourceDraftDigest: hex("draft"),
    };
    for (const col of ["siteId", "postId", "draftVersion", "sourceDraftDigest"] as const)
      await expectDbError(insertGeneric("A", { [col]: cms[col] }), /actions_target_shape/);
    for (const col of Object.keys(cms))
      await expectDbError(
        insertGeneric("A", {
          ...cms,
          targetKind: "cms_post",
          executionMode: "managed",
          [col]: null,
        }),
        /actions_target_shape/,
      );
    await expectDbError(
      insertGeneric("A", { ...cms, targetKind: "cms_post", executionMode: "delegated" }),
      /actions_cms_post_managed/,
    );
    await expectDbError(insertGeneric("A", { targetKind: "other" }), /actions_target_kind_known/);
    await expectDbError(
      insertGeneric("A", { executionMode: "auto" }),
      /actions_execution_mode_known/,
    );
    // The schema accepts both modes for a generic action, with or without a workflow.
    expect(await insertGeneric("A", { executionMode: "managed" })).toHaveLength(1);
    expect(await insertGeneric("A", { workflowId: w.id })).toHaveLength(1);
  });

  it("one open action per post still holds for cms_post; generic actions coexist", async () => {
    const t = ten.A;
    const key = `c${String(++n)}`;
    const w = await withOrg(app, t.org, (tx) => workflow(tx, t, key));
    await withOrg(app, t.org, (tx) => action(tx, t, w, key));
    await expectDbError(
      withOrg(app, t.org, (tx) => action(tx, t, w, `${key}-again`)),
      /actions_one_open_per_post/,
    );
    expect(await insertGeneric("A")).toHaveLength(1);
    expect(await insertGeneric("A")).toHaveLength(1);
  });

  it("target_kind, execution_mode and evidence_level cannot be written directly, even by the owner", async () => {
    const [g] = await insertGeneric("A");
    if (g === undefined) throw new Error("no row");
    await expectDbError(insertGeneric("A", { evidenceLevel: "verified" }), /no evidence level/);
    for (const set of [
      { evidenceLevel: "verified" },
      { targetKind: "cms_post" },
      { executionMode: "managed" },
    ]) {
      await expectDbError(
        pgx.admin.update(actions).set(set).where(eq(actions.id, g.id)),
        /state changes only through action_events/,
      );
      // The app role has no UPDATE right at all.
      await expectDbError(
        withOrg(app, ten.A.org, (tx) => tx.update(actions).set(set).where(eq(actions.id, g.id))),
        /permission denied|state changes only/,
      );
    }
    // Pretending to be the trigger does not help either: only the state columns may differ.
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select set_config('levyrail.action_apply', 'on', true)`);
        await tx.update(actions).set({ executionMode: "managed" }).where(eq(actions.id, g.id));
      }),
      /state changes only through action_events/,
    );
    const after = await read(g.id);
    expect([after.targetKind, after.executionMode, after.evidenceLevel]).toEqual([
      "generic",
      "delegated",
      null,
    ]);
  });

  it("the session flag is not a permission: with it set, a direct UPDATE of a state column is still refused", async () => {
    // Known pattern (docs/escapes.md, #145): a flag set by set_config can be set by anyone who
    // can run SQL. Only an update made from inside the event trigger may pass.
    const a = await dispatching("A");
    await event("A", a.id, "execution", "DISPATCHING", "SUCCEEDED");
    for (const flag of ["on", a.id])
      for (const set of [
        { evidenceLevel: "verified" },
        { evidenceLevel: null },
        { verificationStatus: "VERIFIED" },
        { executionStatus: "FAILED" },
      ])
        await expectDbError(
          pgx.admin.transaction(async (tx) => {
            await tx.execute(sql`select set_config('levyrail.action_apply', ${flag}, true)`);
            await tx.update(actions).set(set).where(eq(actions.id, a.id));
          }),
          /state changes only through action_events/,
        );
    const after = await read(a.id);
    expect([after.executionStatus, after.verificationStatus, after.evidenceLevel]).toEqual([
      "SUCCEEDED",
      "NOT_CHECKED",
      "observed",
    ]);
  });

  it("evidence level follows the events: observed, verified, back to observed", async () => {
    const a = await dispatching("A");
    expect((await read(a.id)).evidenceLevel).toBeNull();
    await event("A", a.id, "execution", "DISPATCHING", "SUCCEEDED");
    expect((await read(a.id)).evidenceLevel).toBe("observed");
    // An executor's success is not verification (rule 6).
    expect((await read(a.id)).verificationStatus).toBe("NOT_CHECKED");
    await verification("A", a.id, "NOT_CHECKED", "VERIFIED", PASS);
    expect((await read(a.id)).evidenceLevel).toBe("verified");
    await verification("A", a.id, "VERIFIED", "FAILED", [["rest_readback", "fail"]]);
    expect((await read(a.id)).evidenceLevel).toBe("observed");
    await verification("A", a.id, "FAILED", "UNKNOWN", [["public_url", "unknown"]]);
    expect((await read(a.id)).evidenceLevel).toBe("observed");
    await verification("A", a.id, "UNKNOWN", "VERIFIED", PASS);
    expect((await read(a.id)).evidenceLevel).toBe("verified");
  });

  it("a new check name does not open a way to VERIFIED: 0015's evidence rule still decides", async () => {
    // Issue #193: only an executed action accepts a verification event, and a generic action
    // cannot execute yet, so the check is made on a cms_post action brought to SUCCEEDED. The
    // source is not one of Levyrail's own, so its evidence level stays null.
    const g = await dispatching("A");
    await event("A", g.id, "execution", "DISPATCHING", "SUCCEEDED", { source: "test" });
    await expectDbError(
      verification("A", g.id, "NOT_CHECKED", "VERIFIED", [["http_check", "pass"]]),
      /not supported by its evidence rows/,
    );
    await expectDbError(
      event("A", g.id, "verification", "NOT_CHECKED", "VERIFIED", { source: "verifier" }),
      /without its evidence rows/,
    );
    const after = await read(g.id);
    expect([after.verificationStatus, after.evidenceLevel]).toEqual(["NOT_CHECKED", null]);
  });

  it("evidence level: UNKNOWN has none; reconciliation observes; an operator decision is self-reported", async () => {
    const u = await dispatching("A");
    await event("A", u.id, "execution", "DISPATCHING", "UNKNOWN");
    expect((await read(u.id)).evidenceLevel).toBeNull();
    await event("A", u.id, "execution", "UNKNOWN", "SUCCEEDED", { source: "reconcile" });
    expect((await read(u.id)).evidenceLevel).toBe("observed");

    const f = await dispatching("B");
    await event("B", f.id, "execution", "DISPATCHING", "UNKNOWN");
    await event("B", f.id, "execution", "UNKNOWN", "FAILED", {
      source: "operator",
      actorKind: "user",
      actorId: ten.B.user,
      reason: "confirmed_not_written",
      data: { note: "CMS log shows no write", evidence: { log: "excerpt" } },
    });
    expect((await read(f.id)).evidenceLevel).toBe("self_reported");

    const d = await dispatching("B");
    await event("B", d.id, "execution", "DISPATCHING", "FAILED");
    expect((await read(d.id)).evidenceLevel).toBe("observed");
  });

  it("an action that never executed is never verified: its VERIFIED event is refused (issue #193)", async () => {
    // Changed with issue #193 (founder decision a1, ADR-007 §2.8): the verification axis now has
    // the execution precondition, so the VERIFIED event of this test no longer commits. The two
    // lines that wrote it now assert its refusal; the assertion below is unchanged.
    const [g] = await insertGeneric("A");
    const c = await cmsAction("B");
    if (g === undefined) throw new Error("no row");
    await expectDbError(
      verification("A", g.id, "NOT_CHECKED", "VERIFIED", PASS),
      /verification NOT_CHECKED → VERIFIED is not allowed/,
    );
    await expectDbError(
      verification("B", c.id, "NOT_CHECKED", "VERIFIED", PASS),
      /verification NOT_CHECKED → VERIFIED is not allowed/,
    );
    for (const id of [g.id, c.id]) {
      const a = await read(id);
      expect([a.executionStatus, a.evidenceLevel]).toEqual(["NOT_STARTED", null]);
    }
  });

  it("the rule itself: an unknown source never raises the level", async () => {
    const level = async (ver: string, exec: string, source: string | null) =>
      (
        await queryRows<{ l: string | null }>(
          pgx.admin,
          sql`select action_evidence_level(${ver}, ${exec}, ${source}) as l`,
        )
      )[0]?.l;
    expect(await level("VERIFIED", "SUCCEEDED", "dispatch")).toBe("verified");
    expect(await level("VERIFIED", "SUCCEEDED", "report")).toBe("verified");
    // verified is a statement about an executed effect (C4 review of #183, ADR-007 §2.8).
    for (const exec of ["NOT_STARTED", "QUEUED", "DISPATCHING", "UNKNOWN"])
      expect(await level("VERIFIED", exec, null)).toBeNull();
    expect(await level("VERIFIED", "FAILED", "dispatch")).toBe("observed");
    expect(await level("VERIFIED", "UNKNOWN", "report")).toBe("self_reported");
    expect(await level("NOT_CHECKED", "SUCCEEDED", "dispatch")).toBe("observed");
    expect(await level("FAILED", "SUCCEEDED", "report")).toBe("self_reported");
    expect(await level("NOT_CHECKED", "UNKNOWN", "report")).toBe("self_reported");
    for (const [exec, source] of [
      ["SUCCEEDED", "test"],
      ["SUCCEEDED", null],
      ["UNKNOWN", "dispatch"],
      ["DISPATCHING", "dispatch"],
      ["NOT_STARTED", "report"],
    ] as const)
      expect(await level("NOT_CHECKED", exec, source)).toBeNull();
  });

  it("tenant: a generic action is visible only to its org and cannot reference another org", async () => {
    const [a] = await insertGeneric("A");
    const [b] = await insertGeneric("B");
    if (a === undefined || b === undefined) throw new Error("no rows");
    for (const [k, own, other] of [
      ["A", a.id, b.id],
      ["B", b.id, a.id],
    ] as const) {
      const seen = await withOrg(app, ten[k].org, (tx) =>
        tx.select({ id: actions.id }).from(actions).where(eq(actions.targetKind, "generic")),
      );
      expect(seen.map((r) => r.id)).toContain(own);
      expect(seen.map((r) => r.id)).not.toContain(other);
    }
    // B's agent, B's workflow, or B's org from A's session: all refused.
    const wB = await withOrg(app, ten.B.org, (tx) => workflow(tx, ten.B, `w${String(++n)}`));
    await expectDbError(
      insertGeneric("A", { agentId: ten.B.agent }),
      /another organization|cross/i,
    );
    await expectDbError(insertGeneric("A", { workflowId: wB.id }), /another organization|cross/i);
    await expectDbError(
      withOrg(app, ten.A.org, (tx) => tx.insert(actions).values(generic("B"))),
      /row-level security/,
    );
    // A's event on B's generic action is refused; B's own event applies.
    await expectDbError(
      event("A", b.id, "authorization", "PENDING", "CANCELLED", { source: "api" }),
      /row-level security|another organization|cross/i,
    );
    await event("B", b.id, "authorization", "PENDING", "CANCELLED", { source: "api" });
    expect((await read(b.id)).closedAt).not.toBeNull();
  });

  it("fail closed until S4: a generic action cannot be queued and cannot get an attempt row", async () => {
    const [g] = await insertGeneric("A");
    if (g === undefined) throw new Error("no row");
    await withOrg(app, ten.A.org, (tx) => authorize(tx, ten.A, g));
    expect((await read(g.id)).authorizationStatus).toBe("AUTHORIZED");
    await expectDbError(
      withOrg(app, ten.A.org, (tx) => queue(tx, ten.A, g)),
      /execution NOT_STARTED → QUEUED is not allowed/,
    );
    expect((await read(g.id)).executionStatus).toBe("NOT_STARTED");
    // An attempt row for a generic action: refused for what it is, whatever site it names —
    // its own tenant's or another tenant's (the 0013 comparison with a NULL site never raised).
    for (const site of [ten.A.site, ten.B.site])
      await expectDbError(
        withOrg(app, ten.A.org, (tx) =>
          tx.insert(publishAttempts).values({
            orgId: ten.A.org,
            actionId: g.id,
            attemptNo: 1,
            siteId: site,
            postId: "1",
            snapshotHash: g.snapshotHash,
            startedAt: T0,
          }),
        ),
        /only a managed cms_post action/,
      );
    // A cms_post action still refuses an attempt on another site or post.
    const a = await dispatching("A");
    const row = await read(a.id);
    for (const over of [{ siteId: ten.B.site }, { postId: "999" }, { snapshotHash: hex("other") }])
      await expectDbError(
        withOrg(app, ten.A.org, (tx) =>
          tx.insert(publishAttempts).values({
            orgId: ten.A.org,
            actionId: a.id,
            attemptNo: 1,
            siteId: row.siteId ?? "",
            postId: row.postId ?? "",
            snapshotHash: row.snapshotHash,
            startedAt: T0,
            ...over,
          }),
        ),
        /target or snapshot differs/,
      );
    expect(
      await pgx.admin.select().from(publishAttempts).where(eq(publishAttempts.actionId, g.id)),
    ).toHaveLength(0);
  });

  it("an event or attempt naming another tenant's org gets only the visibility error, never that tenant's status", async () => {
    const b = await dispatching("B");
    await event("B", b.id, "execution", "DISPATCHING", "SUCCEEDED");
    const asA = (run: (tx: Db) => Promise<unknown>) => withOrg(app, ten.A.org, run);
    const leak = /SUCCEEDED|DISPATCHING|is not allowed|, not /;
    for (const attempt of [
      () =>
        asA((tx) =>
          tx.insert(actionEvents).values({
            orgId: ten.B.org,
            actionId: b.id,
            axis: "execution",
            fromStatus: "PENDING",
            toStatus: "QUEUED",
            actorKind: "system",
            source: "dispatch",
            occurredAt: T0,
          }),
        ),
      () =>
        asA((tx) =>
          tx.insert(publishAttempts).values({
            orgId: ten.B.org,
            actionId: b.id,
            attemptNo: 1,
            siteId: ten.B.site,
            postId: "1",
            snapshotHash: hex("x"),
            startedAt: T0,
          }),
        ),
    ]) {
      let message = "";
      try {
        await attempt();
      } catch (err) {
        for (let e: unknown = err; e instanceof Error; e = e.cause) message += `${e.message}\n`;
      }
      expect(message).toMatch(/row-level security/);
      expect(message).not.toMatch(leak);
    }
  });

  it("an agency sees its client's generic action and not a peer tenant's; the owner cannot insert a level", async () => {
    const agency = await createOrg(pgx.admin, "Agency", "platform");
    const clientOrg = await createOrg(pgx.admin, "Client", "seller", agency);
    const client = await withOrg(app, clientOrg, (tx) => tenant(tx, "Client", 1, clientOrg));
    const key = `g${String(++n)}`;
    const [c] = await withOrg(app, clientOrg, (tx) =>
      tx
        .insert(actions)
        .values({ ...generic("A"), orgId: clientOrg, agentId: client.agent, idempotencyKey: key })
        .returning(),
    );
    const [peer] = await insertGeneric("A");
    const seen = (
      await withOrg(app, agency, (tx) => tx.select({ id: actions.id }).from(actions))
    ).map((r) => r.id);
    expect(seen).toContain(c?.id);
    expect(seen).not.toContain(peer?.id);
    const fromClient = (
      await withOrg(app, clientOrg, (tx) => tx.select({ id: actions.id }).from(actions))
    ).map((r) => r.id);
    expect(fromClient).toEqual([c?.id]);
    await expectDbError(
      pgx.admin.insert(actions).values(generic("A", { evidenceLevel: "observed" })),
      /no evidence level/,
    );
  });

  it("a verification check is checked by format; rows stay append-only", async () => {
    const a = await cmsAction("A");
    const row = (check: string) => ({
      orgId: ten.A.org,
      actionId: a.id,
      check,
      result: "unknown",
      evidence: { error: "timeout" },
      checkedAt: T0,
    });
    const insert = (check: string) =>
      withOrg(pgx.admin, ten.A.org, (tx) =>
        tx.insert(verificationResults).values(row(check)).returning(),
      );
    const [r] = await insert("http_check");
    expect(r?.check).toBe("http_check");
    for (const check of ["Http-Check", "http check", "", "1check", `c${"x".repeat(64)}`])
      await expectDbError(insert(check), /verification_results_check_format/);
    await expectDbError(
      pgx.admin.execute(sql`update verification_results set result = 'pass' where id = ${r?.id}`),
      /append-only/,
    );
  });
});

describePg("upgrade from 0023 to 0024 (real Postgres)", () => {
  const url = process.env.DATABASE_URL ?? "";
  const name = `levyrail_test_${randomBytes(6).toString("hex")}`;
  let pool: pg.Pool;
  let db: Db;

  /** A copy of the migrations folder that stops before `tag`. */
  const migrationsBefore = (tag: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "mig-"));
    cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
    const file = join(dir, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
    journal.entries = journal.entries.slice(
      0,
      journal.entries.findIndex((e) => e.tag === tag),
    );
    writeFileSync(file, JSON.stringify(journal));
    return dir;
  };

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: url });
    await root.connect();
    await root.query(`create database ${name}`);
    await root.end();
    const dbUrl = new URL(url);
    dbUrl.pathname = `/${name}`;
    pool = new pg.Pool({ connectionString: dbUrl.toString(), max: 1 });
    db = drizzle(pool) as unknown as Db;
  });
  afterAll(async () => {
    await pool.end();
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query(`drop database ${name} with (force)`);
    await c.end();
  });

  it("old cms.publish_post rows stay valid and get the evidence level their events support", async () => {
    await migrate(db as never, { migrationsFolder: migrationsBefore("0024_generic_actions") });
    // The old database, written as it was: rows and their events in several states, for two
    // tenants. Triggers are off only to seed history (session_replication_role, one connection).
    const states = [
      ["pending", "PENDING", "NOT_STARTED", "NOT_CHECKED", null, null],
      ["dispatched", "AUTHORIZED", "SUCCEEDED", "NOT_CHECKED", "dispatch", "observed"],
      ["verified", "AUTHORIZED", "SUCCEEDED", "VERIFIED", "dispatch", "verified"],
      ["reconciled", "AUTHORIZED", "SUCCEEDED", "FAILED", "reconcile", "observed"],
      ["unknown", "AUTHORIZED", "UNKNOWN", "NOT_CHECKED", "dispatch", null],
      ["operator", "AUTHORIZED", "FAILED", "NOT_CHECKED", "operator", "self_reported"],
    ] as const;
    const uuid = (a: number, b: number) =>
      `0${String(a)}000000-0000-7000-8000-${String(b).padStart(12, "0")}`;
    await pool.query("set session_replication_role = replica");
    for (const t of [1, 2]) {
      const org = uuid(t, 1);
      await pool.query(`insert into organizations (id, name, kind) values ($1, $2, 'seller')`, [
        org,
        `T${String(t)}`,
      ]);
      await pool.query(`insert into action_agents (id, org_id, name) values ($1, $2, 'w')`, [
        uuid(t, 2),
        org,
      ]);
      await pool.query(
        `insert into cms_sites (id, org_id, kind, base_url, credential_ref)
         values ($1, $2, 'wordpress', $3, 'WP')`,
        [uuid(t, 3), org, `https://t${String(t)}.example`],
      );
      for (const [i, [label, auth, exec, ver, source]] of states.entries()) {
        const draft = uuid(t, 100 + i);
        const wf = uuid(t, 200 + i);
        const act = uuid(t, 300 + i);
        await pool.query(
          `insert into cms_drafts (id, org_id, site_id, post_id) values ($1, $2, $3, $4)`,
          [draft, org, uuid(t, 3), String(100 + i)],
        );
        await pool.query(
          `insert into workflows (id, org_id, agent_id, idempotency_key, fingerprint, site_id, draft_id)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [wf, org, uuid(t, 2), label, hex(label), uuid(t, 3), draft],
        );
        await pool.query(
          `insert into actions (id, org_id, workflow_id, type, agent_id, idempotency_key, fingerprint,
             site_id, post_id, draft_version, source_draft_digest, snapshot_schema, snapshot_hash,
             expires_at, authorization_status, execution_status, verification_status)
           values ($1, $2, $3, 'cms.publish_post', $4, $5, $6, $7, $8, 'v', $9,
             'levyrail.cms_publish.v1', $10, now() + interval '1 hour', $11, $12, $13)`,
          [
            act,
            org,
            wf,
            uuid(t, 2),
            label,
            hex(label),
            uuid(t, 3),
            String(100 + i),
            hex("d"),
            hex(`snap:${label}`),
            auth,
            exec,
            ver,
          ],
        );
        if (source !== null)
          await pool.query(
            `insert into action_events (id, org_id, action_id, seq, axis, from_status, to_status,
               actor_kind, source, occurred_at)
             values ($1, $2, $3, 1, 'execution', 'QUEUED', 'DISPATCHING', 'system', 'dispatch', now()),
                    ($4, $2, $3, 2, 'execution', 'DISPATCHING', $5, 'system', $6, now())`,
            [
              uuid(t, 400 + i),
              org,
              act,
              uuid(t, 500 + i),
              exec === "FAILED" ? "UNKNOWN" : exec,
              source === "operator" ? "dispatch" : source,
            ],
          );
        if (source === "operator")
          await pool.query(
            `insert into action_events (id, org_id, action_id, seq, axis, from_status, to_status,
               actor_kind, source, occurred_at)
             values ($1, $2, $3, 3, 'execution', 'UNKNOWN', 'FAILED', 'system', 'operator', now())`,
            [uuid(t, 600 + i), org, act],
          );
      }
    }
    await pool.query("set session_replication_role = origin");
    const eventsBefore = await pool.query(
      `select md5(string_agg(e::text, '|' order by id)) as h from action_events e`,
    );

    await migrate(db as never, { migrationsFolder: MIGRATIONS_FOLDER });

    const rows = await pool.query<{
      idempotency_key: string;
      target_kind: string;
      execution_mode: string;
      evidence_level: string | null;
      snapshot_hash: string;
      org_id: string;
    }>(
      `select idempotency_key, target_kind, execution_mode, evidence_level, snapshot_hash, org_id from actions`,
    );
    expect(rows.rows).toHaveLength(2 * states.length);
    for (const r of rows.rows) {
      const want = states.find((s) => s[0] === r.idempotency_key);
      expect([r.idempotency_key, r.target_kind, r.execution_mode, r.evidence_level]).toEqual([
        r.idempotency_key,
        "cms_post",
        "managed",
        want?.[5] ?? null,
      ]);
      expect(r.snapshot_hash).toBe(hex(`snap:${r.idempotency_key}`));
    }
    // The event log was not touched by the migration.
    const eventsAfter = await pool.query(
      `select md5(string_agg(e::text, '|' order by id)) as h from action_events e`,
    );
    expect(eventsAfter.rows).toEqual(eventsBefore.rows);
  });
});
