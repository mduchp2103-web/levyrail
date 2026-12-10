// FAILURE 1: an action executed twice. Real Postgres, two tenants, two sites (WordPress fake
// counts every applied write per site).
import { createHash } from "node:crypto";
import {
  actionEvents,
  actions,
  approvals,
  claimJobs,
  costEvents,
  executionReports,
  executionTokens,
  jobs,
  modelOperations,
  publishAttempts,
  runTokenExpiry,
  setKillSwitch,
  usageRecords,
  withOrg,
} from "@levyrail/db";
import type { CmsSiteRef, CmsWriter } from "@levyrail/contracts";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { runDispatch, runReconcile } from "../../apps/worker/src/index.js";
import { json, useApiFixture } from "./api-fixture.js";
import {
  type F,
  delegatedWorld,
  proposeDelegated,
  report,
  requestToken,
  succeeded,
  PAST_SHORT_TOKEN_MS,
  wait,
  withToken,
} from "./delegated.js";
import { at, describePg } from "../adversarial/fixture.js";
import { useWorkerFixture } from "../adversarial/worker-fixture.js";

describePg("double execution — managed mode, approval to job", () => {
  const get = useApiFixture();

  it("eight concurrent approvals of one action record one approval and one dispatch job", async () => {
    const f = get();
    const a = await f.prepare("A");
    const b = await f.prepare("B");
    const replies = await Promise.all(
      Array.from({ length: 8 }, () =>
        Promise.resolve(f.decide(f.keys.humanA, a.action_id, a.snapshot_hash)),
      ),
    );
    // api-spec §2.6: one 201 (recorded), every other answer a 200 replay of the same body.
    expect(replies.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 201]);
    const bodies = await Promise.all(replies.map((r) => r.text()));
    expect(new Set(bodies).size).toBe(1);
    const approved = await f.pg.admin.select().from(approvals);
    expect(approved.map((row) => row.actionId)).toEqual([a.action_id]);
    const queued = await f.pg.admin.select().from(jobs);
    expect(queued.map((row) => [row.actionId, row.kind])).toEqual([[a.action_id, "dispatch"]]);
    expect(queued.some((row) => row.actionId === b.action_id)).toBe(false);
  });
});

describePg("double execution — managed mode, job to CMS write", () => {
  const get = useWorkerFixture();

  it("two workers claiming and running at once write each site exactly once", async () => {
    const f = get();
    const a = await f.prepared("A");
    const b = await f.prepared("B");
    const claims = await Promise.all([
      claimJobs(f.deps.db, f.deps.now(), 60, 10),
      claimJobs(f.deps.db, f.deps.now(), 60, 10),
    ]);
    const claimed = claims.flat();
    expect(claimed.map((job) => job.actionId).sort()).toEqual([a, b].sort());
    // Each worker also runs the job the other one claimed (a duplicated delivery).
    const runs = await Promise.all([...claimed, ...claimed].map((job) => runDispatch(f.deps, job)));
    expect(runs.filter((run) => run === "published")).toHaveLength(2);
    expect(f.writes()).toEqual([1, 1]);
    for (const [side, id] of [
      ["A", a],
      ["B", b],
    ] as const) {
      const rows = await f.rows(side, id);
      expect(rows.status).toBe("SUCCEEDED");
      expect(rows.attempts).toHaveLength(1);
    }
  });

  it("UNKNOWN after a lost response: dispatching the old job again never sends a second write", async () => {
    const f = get();
    const b = await f.prepared("B");
    expect(await runDispatch(f.deps, await f.claim(b))).toBe("published");
    const a = await f.prepared("A");
    const dispatch = await f.claim(a);
    f.drop();
    expect(await runDispatch(f.deps, dispatch)).toBe("unknown");
    expect(f.writes()).toEqual([1, 1]);
    // The same delivery again, and again after the lease ran out.
    expect(await runDispatch(f.deps, dispatch)).not.toBe("published");
    f.setTime(61);
    expect(await runDispatch(f.deps, dispatch)).not.toBe("published");
    expect(f.writes()).toEqual([1, 1]);
    const next = await f.claim(a);
    expect(next.kind).toBe("reconcile");
    expect(await runReconcile(f.deps, next)).toBe("succeeded");
    expect(f.writes()).toEqual([1, 1]);
    expect((await f.rows("A", a)).attempts).toHaveLength(1);
  });
});

// Delegated mode (LEV-012, ADR-007 §5): through the routes, on real Postgres, two tenants.
describePg("double execution — delegated mode (LEV-012, ADR-007 §5)", () => {
  const get = useApiFixture();
  const tokensOf = async (f: F, id: string) =>
    (await f.pg.admin.select().from(executionTokens)).filter((r) => r.actionId === id);
  const statusOf = async (f: F, id: string) =>
    (await f.pg.admin.select().from(actions)).find((r) => r.id === id)?.executionStatus;
  const executionEvents = async (f: F, id: string) =>
    (await f.pg.admin.select().from(actionEvents)).filter(
      (r) => r.actionId === id && r.axis === "execution",
    );
  const reportsOf = async (f: F, id: string) =>
    (await f.pg.admin.select().from(executionReports)).filter((r) => r.actionId === id);
  /** Claims every due token_expiry job once, as a worker would; `run` gives the database's verdict. */
  const claimExpiries = async (f: F) => {
    const claimed = await claimJobs(f.pg.app, new Date(), 60, 10, ["token_expiry"]);
    return (id: string) => {
      const job = claimed.find((j) => j.actionId === id);
      if (job === undefined) throw new Error("no due token_expiry job claimed for this action");
      return withOrg(f.pg.app, job.orgId, (tx) => runTokenExpiry(tx, job, new Date()));
    };
  };

  it("§5.1 a token used twice: same key and body → stored answer; another key → 409; same key, other body → 409", async () => {
    const f = get();
    await delegatedWorld(f);
    const a = await withToken(f, "A", "p1");
    const b = await withToken(f, "B", "p1");
    const first = await report(f, "A", a.id, succeeded(a.token), "r1");
    expect(first.status).toBe(201);
    const stored = await first.text();
    const again = await report(f, "A", a.id, succeeded(a.token), "r1");
    expect(again.status).toBe(200);
    expect(await again.text()).toBe(stored);
    const otherKey = await report(f, "A", a.id, succeeded(a.token), "r2");
    expect(otherKey.status).toBe(409);
    expect(((await json(otherKey)) as { code: string }).code).toBe("result_already_reported");
    const otherBody = await report(f, "A", a.id, succeeded(a.token, 2), "r1");
    expect(otherBody.status).toBe(409);
    expect(((await json(otherBody)) as { code: string }).code).toBe("idempotency_key_mismatch");
    expect(await reportsOf(f, a.id)).toHaveLength(1);
    expect((await executionEvents(f, a.id)).map((e) => e.toStatus)).toEqual([
      "DISPATCHING",
      "SUCCEEDED",
    ]);
    const usage = await f.pg.admin.select().from(usageRecords);
    expect(usage).toHaveLength(1);
    // B's action, with A's token, is the generic 404 and stays untouched.
    expect((await report(f, "B", b.id, succeeded(a.token), "r1")).status).toBe(404);
    expect(await statusOf(f, b.id)).toBe("DISPATCHING");
  });

  it("§5.3 two concurrent token requests with different keys → one token row, one DISPATCHING event, one PENDING cost event", async () => {
    const f = get();
    await delegatedWorld(f);
    const id = await proposeDelegated(f, "A", "p1");
    const other = await proposeDelegated(f, "B", "p1");
    const replies = await Promise.all(
      Array.from({ length: 8 }, (_, i) => requestToken(f, "A", id, `t${String(i)}`)),
    );
    const statuses = replies.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409, 409, 409, 409, 409, 409]);
    for (const r of replies.filter((x) => x.status === 409))
      expect(((await json(r)) as { code: string }).code).toBe("token_already_issued");
    expect(await tokensOf(f, id)).toHaveLength(1);
    expect((await executionEvents(f, id)).map((e) => e.toStatus)).toEqual(["DISPATCHING"]);
    const [op] = (await f.pg.admin.select().from(modelOperations)).filter((o) => o.actionId === id);
    expect(op).toBeDefined();
    const pending = (await f.pg.admin.select().from(costEvents)).filter(
      (e) => e.operationId === op?.id && e.toStatus === "PENDING",
    );
    expect(pending).toHaveLength(1);
    expect(await tokensOf(f, other)).toHaveLength(0);
    expect(await statusOf(f, other)).toBe("NOT_STARTED");
  });

  it("§5.4 replay of the token request with the same key → the same token string; only its hash is stored", async () => {
    const f = get();
    await delegatedWorld(f);
    const id = await proposeDelegated(f, "A", "p1");
    const b = await withToken(f, "B", "p1");
    const first = await requestToken(f, "A", id, "t1");
    expect(first.status).toBe(201);
    const token = ((await json(first)) as { execution_token: string }).execution_token;
    for (const body of [{}, { ttl_seconds: 5 }]) {
      const again = await requestToken(f, "A", id, "t1", body);
      expect(again.status).toBe(200);
      expect(((await json(again)) as { execution_token: string }).execution_token).toBe(token);
    }
    const rows = await tokensOf(f, id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tokenHash).toBe(createHash("sha256").update(token).digest("hex"));
    // Neither token string, nor its MAC, is in any row of any table of the schema.
    const tables = (await f.pg.admin.execute(
      sql`select tablename from pg_tables where schemaname = 'public'`,
    )) as { rows: { tablename: string }[] };
    expect(tables.rows.length).toBeGreaterThan(10);
    for (const secret of [token, b.token].map((t) => t.split(".").at(-1) ?? t)) {
      for (const { tablename } of tables.rows) {
        const hit = (await f.pg.admin.execute(
          sql`select count(*)::int as n from ${sql.identifier(tablename)} t where t::text like ${`%${secret}%`}`,
        )) as { rows: { n: number }[] };
        expect(hit.rows[0]?.n, tablename).toBe(0);
      }
    }
    expect(await tokensOf(f, b.id)).toHaveLength(1);
  });

  it("§5.5 token expired with no report → UNKNOWN; no path issues a second token, also not after FAILED", async () => {
    const f = get();
    await delegatedWorld(f);
    const a = await withToken(f, "A", "p1", 1);
    const b = await withToken(f, "B", "p1");
    await wait(PAST_SHORT_TOKEN_MS);
    const run = await claimExpiries(f);
    expect(await run(a.id)).toBe("expired");
    expect(await statusOf(f, a.id)).toBe("UNKNOWN");
    expect((await executionEvents(f, a.id)).at(-1)).toMatchObject({
      fromStatus: "DISPATCHING",
      toStatus: "UNKNOWN",
      reason: "token_expired",
    });
    // The replay of the first key is the first token, never a new one; another key is refused.
    const replay = await requestToken(f, "A", a.id, "tok-p1");
    expect(replay.status).toBe(200);
    expect(((await json(replay)) as { execution_token: string }).execution_token).toBe(a.token);
    const code = async (r: Response) => ((await json(r)) as { code: string }).code;
    const again = await requestToken(f, "A", a.id, "again");
    expect(again.status).toBe(409);
    expect(await code(again)).toBe("token_already_issued");
    const settled = await f.post(`/v1/actions/${a.id}/resolution`, f.keys.humanA, {
      resolution: "confirmed_not_written",
      note: "the provider console shows no send",
    });
    expect(settled.status).toBe(200);
    expect(await statusOf(f, a.id)).toBe("FAILED");
    const afterFailed = await requestToken(f, "A", a.id, "after-failed");
    expect(afterFailed.status).toBe(409);
    expect(await code(afterFailed)).toBe("token_already_issued");
    expect(await tokensOf(f, a.id)).toHaveLength(1);
    expect(await statusOf(f, b.id)).toBe("DISPATCHING");
  });

  it("§5.6 a late report is stored but leaves execution UNKNOWN: it never re-opens the action", async () => {
    const f = get();
    await delegatedWorld(f);
    // a: the expiry job runs first, then the report. c: the report comes first (late by the
    // database clock), then its already claimed expiry job runs and must do nothing.
    const a = await withToken(f, "A", "p1", 1);
    const c = await withToken(f, "A", "p2", 1);
    const b = await withToken(f, "B", "p1");
    await wait(PAST_SHORT_TOKEN_MS);
    const run = await claimExpiries(f);
    expect(await run(a.id)).toBe("expired");
    for (const x of [a, c]) {
      const r = await report(f, "A", x.id, succeeded(x.token, x === a ? 1 : 2), "r1");
      expect(r.status).toBe(201);
      expect(await json(r)).toMatchObject({
        execution_status: "UNKNOWN",
        evidence_level: "self_reported",
        late: true,
      });
      expect(await statusOf(f, x.id)).toBe("UNKNOWN");
      expect(await reportsOf(f, x.id)).toHaveLength(1);
    }
    expect(await run(c.id)).toBe("noop");
    for (const x of [a, c]) {
      expect(await statusOf(f, x.id)).toBe("UNKNOWN");
      expect((await executionEvents(f, x.id)).map((e) => e.toStatus)).toEqual([
        "DISPATCHING",
        "UNKNOWN",
      ]);
    }
    // The late reports' cost is still recorded, once per provider request id.
    expect(await f.pg.admin.select().from(usageRecords)).toHaveLength(2);
    expect(await statusOf(f, b.id)).toBe("DISPATCHING");
    expect(await reportsOf(f, b.id)).toHaveLength(0);
  });

  it("§5.7 two identical reports at the same time → one report row, one execution event", async () => {
    const f = get();
    await delegatedWorld(f);
    const a = await withToken(f, "A", "p1");
    const b = await withToken(f, "B", "p1");
    const replies = await Promise.all(
      Array.from({ length: 8 }, () => report(f, "A", a.id, succeeded(a.token), "r1")),
    );
    expect(replies.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 201]);
    expect(new Set(await Promise.all(replies.map((r) => r.text()))).size).toBe(1);
    expect(await reportsOf(f, a.id)).toHaveLength(1);
    expect((await executionEvents(f, a.id)).map((e) => e.toStatus)).toEqual([
      "DISPATCHING",
      "SUCCEEDED",
    ]);
    const [op] = (await f.pg.admin.select().from(modelOperations)).filter(
      (o) => o.actionId === a.id,
    );
    expect(op).toBeDefined();
    const usage = await f.pg.admin.select().from(usageRecords);
    expect(usage.map((u) => u.operationId)).toEqual([op?.id]);
    expect(await reportsOf(f, b.id)).toHaveLength(0);
    expect(await statusOf(f, b.id)).toBe("DISPATCHING");
  });

  it("§5.13 a delegated action never gets a dispatch job or a publish attempt; a managed action never gets a token", async () => {
    const f = get();
    await delegatedWorld(f);
    const d = await withToken(f, "A", "p1");
    const e = await withToken(f, "B", "p1");
    expect((await report(f, "A", d.id, succeeded(d.token), "r1")).status).toBe(201);
    for (const x of [d, e]) {
      const kinds = (await f.pg.admin.select().from(jobs))
        .filter((j) => j.actionId === x.id)
        .map((j) => j.kind);
      expect(kinds).not.toContain("dispatch");
      expect(
        (await f.pg.admin.select().from(publishAttempts)).filter((p) => p.actionId === x.id),
      ).toEqual([]);
    }
    // The managed proposals of the fixture are dated on its fixed clock (T0).
    f.setNow(at(0));
    for (const side of ["A", "B"] as const) {
      const m = await f.prepare(side);
      const human = side === "A" ? f.keys.humanA : f.keys.humanB;
      expect((await f.decide(human, m.action_id, m.snapshot_hash)).status).toBe(201);
      // api-spec §4.2: 409 action_not_executable, detail `managed` (issue #772, fixed in #1218).
      const refused = await requestToken(f, side, m.action_id, "t1");
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        code: "action_not_executable",
        detail: "managed",
      });
      expect(await tokensOf(f, m.action_id)).toHaveLength(0);
      expect(await statusOf(f, m.action_id)).toBe("QUEUED");
    }
  });
});

describePg("double execution — kill switch (ADR-008 §5.8)", () => {
  const get = useApiFixture();

  it("kill switch on: a managed QUEUED action is not dispatched (write counter 0), and is dispatched once after it is off", async () => {
    const f = get();
    const writes = { A: 0, B: 0 };
    const writer: CmsWriter = {
      publishPost(site, write) {
        writes[site.id === f.A.site ? "A" : "B"] += 1;
        return Promise.resolve({
          kind: "succeeded",
          post: {
            postId: write.postId,
            status: "publish",
            version: "2027-03-04T10:00:01",
            title: write.title,
            content: write.content,
            link: site.baseUrl,
          },
        });
      },
    };
    // The proposals expire at T0+60 s: every dispatch below happens before that.
    let clock = at(5);
    const deps = {
      db: f.pg.app,
      now: () => clock,
      reader: {
        readPost: (site: CmsSiteRef, postId: string) =>
          Promise.resolve({
            postId,
            status: "draft",
            version: "2027-03-04T09:00:00",
            title: "Draft",
            content: "Original content",
            link: site.baseUrl,
          }),
      },
      writer,
    };
    const queued = async (side: "A" | "B") => {
      const p = await f.prepare(side);
      const human = side === "A" ? f.keys.humanA : f.keys.humanB;
      expect((await f.decide(human, p.action_id, p.snapshot_hash)).status).toBe(201);
      return p.action_id;
    };
    const a = await queued("A");
    const b = await queued("B");
    const switchA = (state: "on" | "off") =>
      setKillSwitch(f.pg.app, f.A.org, {
        userId: f.A.user,
        scope: "org",
        apiKeyId: null,
        state,
        reason: "critical test: stop every write of tenant A",
      });
    const statusOf = async (id: string) =>
      (await f.pg.admin.select().from(actions)).find((r) => r.id === id)?.executionStatus;
    const attemptsOf = async (id: string) =>
      (await f.pg.admin.select().from(publishAttempts)).filter((r) => r.actionId === id);
    await switchA("on");
    const claimed = await claimJobs(f.pg.app, clock, 10, 10, ["dispatch"]);
    const runs = new Map<string, string>();
    for (const job of claimed) runs.set(job.actionId, await runDispatch(deps, job));
    // claim_jobs does not hand out A's dispatch while A's switch is on (ADR-008 §2.5).
    expect(claimed.map((j) => j.actionId)).toEqual([b]);
    expect(runs.get(b)).toBe("published");
    expect(writes).toEqual({ A: 0, B: 1 });
    expect(await statusOf(a)).toBe("QUEUED");
    expect(await attemptsOf(a)).toHaveLength(0);
    await switchA("off");
    clock = at(20);
    const next = (await claimJobs(f.pg.app, clock, 10, 10, ["dispatch"])).find(
      (j) => j.actionId === a,
    );
    if (next === undefined) throw new Error("A's dispatch is not handed out again");
    expect(await runDispatch(deps, next)).toBe("published");
    // The same delivery again after the switch went off writes nothing more.
    expect(await runDispatch(deps, next)).not.toBe("published");
    expect(writes).toEqual({ A: 1, B: 1 });
    expect(await attemptsOf(a)).toHaveLength(1);
    expect(await statusOf(a)).toBe("SUCCEEDED");
  });
});
