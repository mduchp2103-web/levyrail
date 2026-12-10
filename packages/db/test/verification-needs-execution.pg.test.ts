// REAL POSTGRES: migration 0028 (issue #193, ADR-007 §2.8, ADR-001c §3 as amended). A verification
// event is accepted only for an action whose execution is SUCCEEDED, whoever inserts it and
// however: through the application's insert, or with SQL sent straight to the database, as the
// runtime role and as the owner. Two tenants, two sites.
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

describePg("a verification event needs execution SUCCEEDED (0028, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 12, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const exec = (k: "A" | "B", id: string, from: string, to: string, over: object = {}) =>
    withOrg(app, ten[k].org, (tx) =>
      tx.insert(actionEvents).values({
        orgId: ten[k].org,
        actionId: id,
        axis: "execution",
        fromStatus: from,
        toStatus: to,
        actorKind: "system",
        source: "dispatch",
        occurredAt: T0,
        ...over,
      }),
    );
  /** A cms_post action of tenant `k` brought to the named execution status. */
  const actionAt = async (k: "A" | "B", status: string) => {
    const key = `v${String(++n)}`;
    const a = await withOrg(app, ten[k].org, async (tx) =>
      action(tx, ten[k], await workflow(tx, ten[k], key), key),
    );
    if (status === "NOT_STARTED") return a;
    await withOrg(app, ten[k].org, async (tx) => {
      await authorize(tx, ten[k], a);
      await queue(tx, ten[k], a);
    });
    if (status === "QUEUED") return a;
    await exec(k, a.id, "QUEUED", "DISPATCHING");
    if (status === "DISPATCHING") return a;
    if (status === "FAILED_BY_OPERATOR") {
      await exec(k, a.id, "DISPATCHING", "UNKNOWN");
      await exec(k, a.id, "UNKNOWN", "FAILED", {
        source: "operator",
        actorKind: "user",
        actorId: ten[k].user,
        reason: "confirmed_not_written",
        data: { note: "no write in the CMS log", evidence: { log: "excerpt" } },
      });
      return a;
    }
    await exec(k, a.id, "DISPATCHING", status);
    return a;
  };
  /** A complete, passing verifier run for the action, written by `db` in one transaction. */
  const verifyJobs = new Map<string, string>();
  const verifierRun = (db: Db, k: "A" | "B", actionId: string, to: string, from = "NOT_CHECKED") =>
    db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.org_id', ${ten[k].org}, true)`);
      // One open verify job per action: a later run of the same action cites the same job.
      const known = verifyJobs.get(actionId);
      const [job] =
        known !== undefined
          ? [{ id: known }]
          : await tx
              .insert(jobs)
              .values({ orgId: ten[k].org, kind: "verify", actionId, runAfter: T0 })
              .returning({ id: jobs.id });
      if (job !== undefined && db === pgx.admin) verifyJobs.set(actionId, job.id);
      const result = to === "VERIFIED" ? "pass" : to === "FAILED" ? "fail" : "unknown";
      const rows = await tx
        .insert(verificationResults)
        .values(
          ["rest_readback", "public_url"].map((check) => ({
            orgId: ten[k].org,
            actionId,
            jobId: job?.id ?? "",
            check,
            result,
            addressClass: check === "public_url" && result === "pass" ? "public" : null,
            evidence: { test: true },
            checkedAt: T0,
          })),
        )
        .returning({ id: verificationResults.id });
      // The event itself is raw SQL: nothing of the application's insert code is involved.
      await tx.execute(
        sql`insert into action_events (id, org_id, action_id, axis, from_status, to_status, actor_kind, source, data, occurred_at)
            values (gen_random_uuid(), ${ten[k].org}, ${actionId}, 'verification', ${from}, ${to}, 'system', 'verifier',
                    ${JSON.stringify({ results: rows.map((r) => r.id) })}::jsonb, ${T0.toISOString()}::timestamptz)`,
      );
    });
  const state = async (id: string) => {
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, id));
    const [e] = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from action_events where action_id = ${id} and axis = 'verification'`,
    );
    return {
      execution: a?.executionStatus,
      verification: a?.verificationStatus,
      level: a?.evidenceLevel,
      verificationEvents: Number(e?.n),
    };
  };

  it("an action that has not executed refuses VERIFIED, FAILED and UNKNOWN, from the runtime role and from the owner", async () => {
    for (const status of [
      "NOT_STARTED",
      "QUEUED",
      "DISPATCHING",
      "UNKNOWN",
      "FAILED",
      "FAILED_BY_OPERATOR",
    ])
      for (const k of ["A", "B"] as const) {
        const a = await actionAt(k, status);
        const before = await state(a.id);
        for (const to of ["VERIFIED", "FAILED", "UNKNOWN"])
          for (const db of [pgx.admin])
            await expectDbError(
              verifierRun(db, k, a.id, to),
              new RegExp(`verification NOT_CHECKED → ${to} is not allowed`),
            );
        // Nothing moved and nothing was stored: the refused run rolled back as a whole.
        expect(await state(a.id)).toEqual(before);
        expect(before.verification).toBe("NOT_CHECKED");
        expect(before.verificationEvents).toBe(0);
        const leftovers = await queryRows<{ n: string }>(
          pgx.admin,
          sql`select count(*)::text as n from verification_results where action_id = ${a.id}`,
        );
        expect(leftovers[0]?.n).toBe("0");
      }
  });

  it("a generic action, which cannot execute yet, never accepts a verification event", async () => {
    const key = `g${String(++n)}`;
    const [g] = await withOrg(app, ten.A.org, (tx) =>
      tx
        .insert(actions)
        .values({
          orgId: ten.A.org,
          type: "http.request",
          agentId: ten.A.agent,
          idempotencyKey: key,
          fingerprint: hex(key),
          targetKind: "generic",
          executionMode: "delegated",
          snapshotSchema: "levyrail.action.v1",
          snapshotHash: hex(`snap:${key}`),
          expiresAt: new Date(T0.getTime() + 3_600_000),
        })
        .returning(),
    );
    if (g === undefined) throw new Error("no row");
    for (const db of [pgx.admin])
      await expectDbError(
        verifierRun(db, "A", g.id, "VERIFIED"),
        /verification NOT_CHECKED → VERIFIED is not allowed/,
      );
    expect(await state(g.id)).toEqual({
      execution: "NOT_STARTED",
      verification: "NOT_CHECKED",
      level: null,
      verificationEvents: 0,
    });
  });

  it("an executed action is verified as before, and a later run may change the result", async () => {
    for (const k of ["A", "B"] as const) {
      const a = await actionAt(k, "SUCCEEDED");
      await verifierRun(pgx.admin, k, a.id, "VERIFIED");
      expect(await state(a.id)).toEqual({
        execution: "SUCCEEDED",
        verification: "VERIFIED",
        level: "verified",
        verificationEvents: 1,
      });
    }
    // Reconciliation's SUCCEEDED counts the same, and a later run on the same (closed) action
    // may change the result in either direction.
    const u = await actionAt("A", "UNKNOWN");
    await exec("A", u.id, "UNKNOWN", "SUCCEEDED", { source: "reconcile" });
    await verifierRun(pgx.admin, "A", u.id, "FAILED");
    expect((await state(u.id)).verification).toBe("FAILED");
    await verifierRun(pgx.admin, "A", u.id, "VERIFIED", "FAILED");
    expect(await state(u.id)).toEqual({
      execution: "SUCCEEDED",
      verification: "VERIFIED",
      level: "verified",
      verificationEvents: 2,
    });
    await verifierRun(pgx.admin, "A", u.id, "UNKNOWN", "VERIFIED");
    expect((await state(u.id)).level).toBe("observed");
  });

  it("the table itself refuses a verification status without execution SUCCEEDED, even with every trigger off", async () => {
    const a = await actionAt("A", "QUEUED");
    const client = await pgx.adminPool.connect();
    try {
      await client.query("set session_replication_role = replica");
      await expect(
        client.query("update actions set verification_status = 'VERIFIED' where id = $1", [a.id]),
      ).rejects.toThrow(/actions_verification_needs_execution/);
    } finally {
      await client.query("set session_replication_role = origin");
      client.release();
    }
    expect((await state(a.id)).verification).toBe("NOT_CHECKED");
  });

  it("tenant A cannot verify tenant B's executed action", async () => {
    const b = await actionAt("B", "SUCCEEDED");
    await expectDbError(
      app.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.org_id', ${ten.A.org}, true)`);
        await tx.execute(
          sql`insert into action_events (id, org_id, action_id, axis, from_status, to_status, actor_kind, source, data, occurred_at)
              values (gen_random_uuid(), ${ten.B.org}, ${b.id}, 'verification', 'NOT_CHECKED', 'VERIFIED', 'system', 'verifier', '{"results":[]}'::jsonb, now())`,
        );
      }),
      /written by record_verification only/,
    );
    expect((await state(b.id)).verification).toBe("NOT_CHECKED");
  });
});

describePg("upgrade from 0027 to 0028 (real Postgres)", () => {
  const url = process.env.DATABASE_URL ?? "";
  const name = `levyrail_test_${randomBytes(6).toString("hex")}`;
  let pool: pg.Pool;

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
  });
  afterAll(async () => {
    await pool.end();
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query(`drop database ${name} with (force)`);
    await c.end();
  });

  it("a database holding VERIFIED on an unexecuted action does not migrate silently; a clean one does", async () => {
    const db = drizzle(pool);
    await migrate(db, { migrationsFolder: migrationsBefore("0028_verification_needs_execution") });
    // History as it could be written until now, for two tenants: one honest row (executed and
    // verified) and one that was "verified" without ever executing.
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
        `insert into cms_sites (id, org_id, kind, base_url, credential_ref) values ($1, $2, 'wordpress', $3, 'WP')`,
        [uuid(t, 3), org, `https://t${String(t)}.example`],
      );
      for (const [i, [exec, ver]] of [
        ["SUCCEEDED", "VERIFIED"],
        ["NOT_STARTED", "VERIFIED"],
      ].entries()) {
        await pool.query(
          `insert into cms_drafts (id, org_id, site_id, post_id) values ($1, $2, $3, $4)`,
          [uuid(t, 100 + i), org, uuid(t, 3), String(100 + i)],
        );
        await pool.query(
          `insert into workflows (id, org_id, agent_id, idempotency_key, fingerprint, site_id, draft_id)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [
            uuid(t, 200 + i),
            org,
            uuid(t, 2),
            `k${String(i)}`,
            hex(`k${String(i)}`),
            uuid(t, 3),
            uuid(t, 100 + i),
          ],
        );
        await pool.query(
          `insert into actions (id, org_id, workflow_id, type, agent_id, idempotency_key, fingerprint, site_id,
             post_id, draft_version, source_draft_digest, snapshot_schema, snapshot_hash, expires_at,
             authorization_status, execution_status, verification_status)
           values ($1, $2, $3, 'cms.publish_post', $4, $5, $6, $7, $8, 'v', $9, 'levyrail.cms_publish.v1', $10,
             now() + interval '1 hour', 'PENDING', $11, $12)`,
          [
            uuid(t, 300 + i),
            org,
            uuid(t, 200 + i),
            uuid(t, 2),
            `k${String(i)}`,
            hex(`k${String(i)}`),
            uuid(t, 3),
            String(100 + i),
            hex("d"),
            hex(`s${String(i)}`),
            exec,
            ver,
          ],
        );
      }
    }
    await pool.query("set session_replication_role = origin");
    let message = "";
    try {
      await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    } catch (err) {
      for (let e: unknown = err; e instanceof Error; e = e.cause) message += `${e.message}\n`;
    }
    expect(message).toMatch(/actions_verification_needs_execution/);
    // Nothing of 0028 was applied: the migration is one transaction.
    const applied = await pool.query<{ n: string }>(
      `select count(*)::text as n from pg_constraint where conname = 'actions_verification_needs_execution'`,
    );
    expect(applied.rows[0]?.n).toBe("0");
    // Once the unexecuted rows are dealt with by an operator, the migration applies.
    await pool.query("set session_replication_role = replica");
    await pool.query(
      `update actions set verification_status = 'NOT_CHECKED' where execution_status <> 'SUCCEEDED'`,
    );
    await pool.query("set session_replication_role = origin");
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    const rows = await pool.query<{ e: string; v: string }>(
      `select execution_status as e, verification_status as v from actions order by 1`,
    );
    expect(rows.rows).toEqual([
      { e: "NOT_STARTED", v: "NOT_CHECKED" },
      { e: "NOT_STARTED", v: "NOT_CHECKED" },
      { e: "SUCCEEDED", v: "VERIFIED" },
      { e: "SUCCEEDED", v: "VERIFIED" },
    ]);
  });
});
