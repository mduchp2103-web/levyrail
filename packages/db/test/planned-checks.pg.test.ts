// REAL POSTGRES: migration 0034 (LEV-013 slice A4.3a; docs/lev-013/spec.md §5a; hard rule 6).
// VERIFIED needs a passing row of the verify job for every PLANNED check of the action. A null
// plan is the rule of 0015. Two tenants, two sites.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actions,
  jobs,
  verificationResults,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, authorize, hex, queue, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("the verification plan of an action (0034, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 40, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  type K = "A" | "B";
  /** A cms_post action of tenant `k` with the given plan (undefined: the column is left out). */
  const insertAction = (k: K, plan?: string[] | null) =>
    withOrg(app, ten[k].org, async (tx) => {
      const key = `p${String(++n)}`;
      const w = await workflow(tx, ten[k], key);
      const [a] = await tx
        .insert(actions)
        .values({
          orgId: ten[k].org,
          workflowId: w.id,
          type: "cms.publish_post",
          agentId: ten[k].agent,
          idempotencyKey: key,
          fingerprint: hex(key),
          siteId: ten[k].site,
          postId: w.postId,
          draftVersion: "2027-03-04T09:00:00",
          sourceDraftDigest: hex("draft"),
          snapshotSchema: "levyrail.cms_publish.v1",
          snapshotHash: hex(`body-${key}`),
          expiresAt: new Date(T0.getTime() + 3_600_000),
          ...(plan === undefined ? {} : { plannedChecks: plan }),
        })
        .returning();
      if (a === undefined) throw new Error("no action");
      return a;
    });
  /** The action executed: authorized, queued, dispatched, SUCCEEDED. */
  const executed = async (k: K, plan?: string[] | null) => {
    const a = await insertAction(k, plan);
    await withOrg(app, ten[k].org, async (tx) => {
      await authorize(tx, ten[k], a);
      await queue(tx, ten[k], a);
    });
    for (const [from, to] of [
      ["QUEUED", "DISPATCHING"],
      ["DISPATCHING", "SUCCEEDED"],
    ] as const)
      await withOrg(app, ten[k].org, (tx) =>
        tx.insert(actionEvents).values({
          orgId: ten[k].org,
          actionId: a.id,
          axis: "execution",
          fromStatus: from,
          toStatus: to,
          actorKind: "system",
          source: "dispatch",
          occurredAt: T0,
        }),
      );
    return a;
  };
  /**
   * One verifier run in one transaction: a verify job, one result row per entry of `rows`, and
   * the verification event citing them. Returns "ok" or the error text.
   */
  const run = (
    k: K,
    actionId: string,
    rows: [check: string, result: "pass" | "fail" | "unknown"][],
    to: "VERIFIED" | "FAILED" | "UNKNOWN",
    opts: { from?: string; job?: string; cite?: string[] } = {},
  ) =>
    withOrg(pgx.admin, ten[k].org, async (tx) => {
      const jobId =
        opts.job ??
        (
          await tx
            .insert(jobs)
            .values({ orgId: ten[k].org, kind: "verify", actionId, runAfter: T0 })
            .returning({ id: jobs.id })
        )[0]?.id ??
        "";
      const written =
        rows.length === 0
          ? []
          : await tx
              .insert(verificationResults)
              .values(
                rows.map(([check, result]) => ({
                  orgId: ten[k].org,
                  actionId,
                  jobId,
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
        fromStatus: opts.from ?? "NOT_CHECKED",
        toStatus: to,
        actorKind: "system",
        source: "verifier",
        data: { results: [...written.map((r) => r.id), ...(opts.cite ?? [])] },
        occurredAt: T0,
      });
      return { jobId, ids: written.map((r) => r.id) };
    }).then(
      (r) => ({ ok: true as const, error: "", ...r }),
      (e: unknown) => {
        const out: string[] = [];
        for (let x: unknown = e; x instanceof Error; x = x.cause) out.push(x.message);
        return { ok: false as const, error: out.join(" <- "), jobId: "", ids: [] as string[] };
      },
    );
  const status = async (id: string) =>
    (await pgx.admin.select().from(actions).where(eq(actions.id, id)))[0]?.verificationStatus;
  const REFUSED = /is not supported by its evidence rows/;

  it("a null plan is the rule of 0015: both WordPress checks must pass", async () => {
    for (const plan of [undefined, null]) {
      const a = await executed("A", plan);
      expect(
        (await pgx.admin.select().from(actions).where(eq(actions.id, a.id)))[0]?.plannedChecks,
      ).toBeNull();
      expect((await run("A", a.id, [["rest_readback", "pass"]], "VERIFIED")).error).toMatch(
        REFUSED,
      );
      expect((await run("A", a.id, [["http_check", "pass"]], "VERIFIED")).error).toMatch(REFUSED);
      expect(
        (
          await run(
            "A",
            a.id,
            [
              ["rest_readback", "pass"],
              ["public_url", "pass"],
            ],
            "VERIFIED",
          )
        ).ok,
      ).toBe(true);
      expect(await status(a.id)).toBe("VERIFIED");
    }
  });

  it("a plan of one check: VERIFIED with its passing row, and with no other check in its place", async () => {
    const a = await executed("A", ["http_check"]);
    expect((await run("A", a.id, [["public_url", "pass"]], "VERIFIED")).error).toMatch(REFUSED);
    expect(
      (
        await run(
          "A",
          a.id,
          [
            ["rest_readback", "pass"],
            ["public_url", "pass"],
          ],
          "VERIFIED",
        )
      ).error,
    ).toMatch(REFUSED);
    expect((await run("A", a.id, [["http_check", "unknown"]], "VERIFIED")).error).toMatch(REFUSED);
    expect((await run("A", a.id, [], "VERIFIED")).error).toMatch(
      /not supported|without its evidence/,
    );
    expect(await status(a.id)).toBe("NOT_CHECKED");
    expect((await run("A", a.id, [["http_check", "pass"]], "VERIFIED")).ok).toBe(true);
    expect(await status(a.id)).toBe("VERIFIED");
  });

  it("an empty plan takes no verification event: never VERIFIED, and it stays NOT_CHECKED", async () => {
    const a = await executed("A", []);
    for (const rows of [
      [["http_check", "pass"]],
      [
        ["rest_readback", "pass"],
        ["public_url", "pass"],
      ],
      [
        ["http_check", "pass"],
        ["rest_readback", "pass"],
        ["public_url", "pass"],
      ],
    ] as [string, "pass"][][])
      expect((await run("A", a.id, rows, "VERIFIED")).error).toMatch(REFUSED);
    // ADR-006 §2.6: nothing was planned, so nothing is recorded as checked, failed or undecided.
    expect((await run("A", a.id, [["http_check", "pass"]], "UNKNOWN")).error).toMatch(REFUSED);
    expect((await run("A", a.id, [["http_check", "unknown"]], "UNKNOWN")).error).toMatch(REFUSED);
    expect((await run("A", a.id, [["http_check", "fail"]], "FAILED")).error).toMatch(REFUSED);
    expect(await status(a.id)).toBe("NOT_CHECKED");
    // Tenant B's action with a plan is decided as usual.
    const b = await executed("B", ["http_check"]);
    expect((await run("B", b.id, [["http_check", "fail"]], "FAILED")).ok).toBe(true);
    expect(await status(b.id)).toBe("FAILED");
  });

  it("two rows of one planned check, a pass and an unknown: not VERIFIED, UNKNOWN", async () => {
    for (const k of ["A", "B"] as const) {
      const a = await executed(k, ["http_check"]);
      const rows: [string, "pass" | "unknown"][] = [
        ["http_check", "pass"],
        ["http_check", "unknown"],
      ];
      expect((await run(k, a.id, rows, "VERIFIED")).error).toMatch(REFUSED);
      expect((await run(k, a.id, rows, "UNKNOWN")).ok).toBe(true);
      expect(await status(a.id)).toBe("UNKNOWN");
    }
    // An unknown row of a check outside the plan does not stop VERIFIED.
    const c = await executed("A", ["http_check"]);
    expect(
      (
        await run(
          "A",
          c.id,
          [
            ["http_check", "pass"],
            ["public_url", "unknown"],
          ],
          "VERIFIED",
        )
      ).ok,
    ).toBe(true);
  });

  it("a plan of two: one pass is UNKNOWN only; a fail is FAILED only; both pass is VERIFIED", async () => {
    const plan = ["http_check", "public_url"];
    const one = await executed("B", plan);
    expect((await run("B", one.id, [["http_check", "pass"]], "VERIFIED")).error).toMatch(REFUSED);
    expect(
      (
        await run(
          "B",
          one.id,
          [
            ["http_check", "pass"],
            ["public_url", "unknown"],
          ],
          "VERIFIED",
        )
      ).error,
    ).toMatch(REFUSED);
    expect((await run("B", one.id, [["http_check", "pass"]], "FAILED")).error).toMatch(REFUSED);
    expect(
      (
        await run(
          "B",
          one.id,
          [
            ["http_check", "pass"],
            ["public_url", "unknown"],
          ],
          "UNKNOWN",
        )
      ).ok,
    ).toBe(true);

    const bad = await executed("B", plan);
    const rows: [string, "pass" | "fail"][] = [
      ["http_check", "pass"],
      ["public_url", "fail"],
    ];
    expect((await run("B", bad.id, rows, "VERIFIED")).error).toMatch(REFUSED);
    expect((await run("B", bad.id, rows, "UNKNOWN")).error).toMatch(REFUSED);
    expect((await run("B", bad.id, rows, "FAILED")).ok).toBe(true);

    const good = await executed("B", plan);
    expect(
      (
        await run(
          "B",
          good.id,
          [
            ["http_check", "pass"],
            ["public_url", "pass"],
          ],
          "UNKNOWN",
        )
      ).error,
    ).toMatch(REFUSED);
    // A passing row of a check outside the plan neither helps nor hurts.
    expect(
      (
        await run(
          "B",
          good.id,
          [
            ["http_check", "pass"],
            ["public_url", "pass"],
            ["rest_readback", "pass"],
          ],
          "VERIFIED",
        )
      ).ok,
    ).toBe(true);
    expect(await status(good.id)).toBe("VERIFIED");
  });

  it("rows of another job, of another action or of another tenant do not count", async () => {
    const a = await executed("A", ["http_check"]);
    const other = await executed("A", ["http_check"]);
    const b = await executed("B", ["http_check"]);
    // Passing rows that exist elsewhere.
    const elsewhere = await run("A", other.id, [["http_check", "pass"]], "VERIFIED");
    const foreign = await run("B", b.id, [["http_check", "pass"]], "VERIFIED");
    expect([elsewhere.ok, foreign.ok]).toEqual([true, true]);
    // Cited from A's own event for action `a`: not rows of this action.
    for (const cite of [elsewhere.ids, foreign.ids])
      expect((await run("A", a.id, [], "VERIFIED", { cite })).error).toMatch(REFUSED);
    expect(await status(a.id)).toBe("NOT_CHECKED");
    // (Rows of two jobs of one action cannot be built here: one open verify job per action.)
  });

  it("a generic action without a plan never falls back to the WordPress checks", async () => {
    /** A delegated generic action, forced to execution SUCCEEDED by the owner (no route does yet). */
    const generic = async (k: K, plan: string[] | null) => {
      const [row] = await queryRows<{ id: string }>(
        pgx.admin,
        sql`insert into actions (id, org_id, type, agent_id, idempotency_key, fingerprint, target_kind, execution_mode,
                                 snapshot_schema, snapshot_hash, expires_at, planned_checks)
            values (gen_random_uuid(), ${ten[k].org}::uuid, 'http.request', ${ten[k].agent}::uuid, ${`g${String(++n)}`},
                    ${hex(`gf${String(n)}`)}, 'generic', 'delegated', 'levyrail.action.v1', ${hex(`gs${String(n)}`)},
                    now() + interval '1 hour', ${plan === null ? null : sql`${`{${plan.join(",")}}`}::text[]`})
            returning id`,
      );
      const id = row?.id ?? "";
      // Only the owner can do this, and only with the table's triggers off for the statement:
      // guard_actions lets no direct update through, whoever runs it.
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`alter table actions disable trigger user`);
        await tx.execute(
          sql`update actions set authorization_status = 'AUTHORIZED', execution_status = 'SUCCEEDED' where id = ${id}::uuid`,
        );
        await tx.execute(sql`alter table actions enable trigger user`);
      });
      return id;
    };
    const wordpress: [string, "pass"][] = [
      ["rest_readback", "pass"],
      ["public_url", "pass"],
    ];
    for (const k of ["A", "B"] as const) {
      // No plan on a generic action is "nothing to verify": no verification event at all.
      const none = await generic(k, null);
      expect((await run(k, none, wordpress, "VERIFIED")).error).toMatch(REFUSED);
      expect((await run(k, none, [["http_check", "pass"]], "VERIFIED")).error).toMatch(REFUSED);
      expect((await run(k, none, [["rest_readback", "unknown"]], "UNKNOWN")).error).toMatch(
        REFUSED,
      );
      expect((await run(k, none, [["rest_readback", "fail"]], "FAILED")).error).toMatch(REFUSED);
      expect(await status(none)).toBe("NOT_CHECKED");
      // The same generic action with its own plan is verified by that plan, and only by it.
      const planned = await generic(k, ["http_check"]);
      expect((await run(k, planned, wordpress, "VERIFIED")).error).toMatch(REFUSED);
      expect((await run(k, planned, [["http_check", "pass"]], "VERIFIED")).ok).toBe(true);
      expect(await status(planned)).toBe("VERIFIED");
    }
    // A cms_post action without a plan keeps the rule of 0015.
    const cms = await executed("A");
    expect((await run("A", cms.id, wordpress, "VERIFIED")).ok).toBe(true);
  });

  it("the plan is well formed and never changes", async () => {
    for (const plan of [
      ["http_check", "http_check"],
      ["Http_check"],
      ["http check"],
      [""],
      ["a".repeat(65)],
      ["x1", "x2", "x3", "x4", "x5", "x6", "x7", "x8", "x9"],
      // A comma inside one name is not a separator between two valid names.
      ["http_check,public_url"],
      ["a,b"],
      ["http_check", "x,y"],
    ])
      await expectDbError(
        insertAction("A", plan),
        /actions_planned_checks_valid|names a check twice/,
      );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.execute(sql`
          insert into actions (id, org_id, type, agent_id, idempotency_key, fingerprint, target_kind, execution_mode,
                               snapshot_schema, snapshot_hash, expires_at, planned_checks)
          values (gen_random_uuid(), ${ten.A.org}::uuid, 'http.request', ${ten.A.agent}::uuid, ${`n${String(++n)}`}, ${hex("f")},
                  'generic', 'delegated', 'levyrail.action.v1', ${hex("s")}, now() + interval '1 hour',
                  array['http_check', null]::text[])`),
      ),
      /actions_planned_checks_valid|names a check twice/,
    );
    expect(
      (await insertAction("A", ["x1", "x2", "x3", "x4", "x5", "x6", "x7", "x8"])).plannedChecks,
    ).toHaveLength(8);
    const a = await insertAction("A", ["http_check"]);
    for (const q of [
      sql`update actions set planned_checks = array['public_url'] where id = ${a.id}`,
      sql`update actions set planned_checks = null where id = ${a.id}`,
      sql`update actions set planned_checks = '{}' where id = ${a.id}`,
    ]) {
      await expectDbError(
        withOrg(app, ten.A.org, (tx) => tx.execute(q)),
        /permission denied|state changes only through action_events/,
      );
      await expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`select set_config('levyrail.action_apply', ${a.id}, true)`);
          await tx.execute(q);
        }),
        /state changes only through action_events/,
      );
    }
  });
});
