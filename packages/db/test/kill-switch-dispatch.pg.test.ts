// REAL POSTGRES: migration 0039 (LEV-012 slice S3b; ADR-008 §2.5; docs/lev-012/spec.md §5.1
// "Locks" and "Managed dispatch", §5.2 cases 5, 6, 6a–6d, 7): a switch that is on stops managed
// dispatch — no claim of a covered dispatch job, no attempt row — and "switch on" is never
// starved by the inserts it stops. Tenants A (two keys), B and C, one site each.
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actions,
  apiKeys,
  cancelAction,
  claimJobs,
  jobs,
  publishAttempts,
  withOrg,
} from "../src/index.js";
import {
  T0,
  type Tenant,
  authorize,
  hex,
  move,
  queue,
  tenant,
  workflow,
} from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B" | "C";
interface Queued {
  id: string;
  k: K;
  siteId: string;
  postId: string;
  snapshotHash: string;
}
const later = (ms: number) => new Date(T0.getTime() + ms);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** True when `p` is still waiting (for a lock) after `ms`. */
const pending = async (p: Promise<unknown>, ms = 400): Promise<boolean> =>
  Promise.race([
    p.then(
      () => false,
      () => false,
    ),
    sleep(ms).then(() => true),
  ]);
/** `p` must RESOLVE, and soon: a wait that is over cannot last, so the limit is generous. */
const soon = async <T>(p: Promise<T>, ms = 5000): Promise<T> =>
  Promise.race([
    p,
    sleep(ms).then(() => {
      throw new Error(`still waiting after ${String(ms)} ms`);
    }),
  ]);

describePg("kill switch: managed dispatch stops (0039, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant>;
  const keys = {} as Record<"A1" | "A2" | "B1" | "C1", string>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B", "C"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 60, org));
    }
    for (const name of ["A1", "A2", "B1", "C1"] as const) {
      const t = ten[name.charAt(0) as K];
      const [row] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: t.org,
          prefix: `lr_test_kd0000${name.toLowerCase()}`,
          secretHash: hex(name),
          scopes: ["actions:write"],
          agentId: t.agent,
        })
        .returning({ id: apiKeys.id });
      keys[name] = row?.id ?? "";
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** An approved, QUEUED action of tenant `k` with its dispatch job, proposed with `key`. */
  const queued = (k: K, key: keyof typeof keys | null = null): Promise<Queued> =>
    withOrg(app, ten[k].org, async (tx) => {
      const t = ten[k];
      const name = `a-${String(++n)}`;
      const w = await workflow(tx, t, name);
      const [a] = await tx
        .insert(actions)
        .values({
          orgId: t.org,
          workflowId: w.id,
          type: "cms.publish_post",
          agentId: t.agent,
          apiKeyId: key === null ? null : keys[key],
          idempotencyKey: name,
          fingerprint: hex(name),
          siteId: t.site,
          postId: w.postId,
          draftVersion: "2027-03-04T09:00:00",
          sourceDraftDigest: hex("draft"),
          snapshotSchema: "levyrail.cms_publish.v1",
          snapshotHash: hex(name),
          expiresAt: later(3_600_000),
        })
        .returning();
      if (a === undefined) throw new Error("no action");
      await authorize(tx, t, a);
      await queue(tx, t, a);
      return { id: a.id, k, siteId: t.site, postId: w.postId, snapshotHash: a.snapshotHash };
    });
  /** What the dispatch code writes before the CMS call: DISPATCHING and the attempt row. */
  const attemptIn = async (tx: Db, a: Queued) => {
    await move(tx, ten[a.k].org, a.id, "execution", "QUEUED", "DISPATCHING");
    await tx.insert(publishAttempts).values({
      orgId: ten[a.k].org,
      actionId: a.id,
      attemptNo: 1,
      siteId: a.siteId,
      postId: a.postId,
      snapshotHash: a.snapshotHash,
      startedAt: T0,
    });
  };
  const attempt = (a: Queued) => withOrg(app, ten[a.k].org, (tx) => attemptIn(tx, a));
  /** A transaction that did `first` and stays open until `release()`. */
  const hold = async (org: string | null, first: (tx: Db) => Promise<unknown>) => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    let failed!: (e: unknown) => void;
    const ready = new Promise<void>((ok, no) => ((started = ok), (failed = no)));
    const body = async (tx: Db) => {
      await first(tx).then(started, (e: unknown) => {
        failed(e);
        throw e;
      });
      await gate;
    };
    const done = org === null ? app.transaction(body) : withOrg(app, org, body);
    done.catch(() => undefined);
    await ready;
    return { release, done };
  };
  const holdAttempt = (a: Queued) => hold(ten[a.k].org, (tx) => attemptIn(tx, a));
  const setSql = (k: K, state: string, key: keyof typeof keys | null) =>
    sql`select id from set_kill_switch(${key === null ? "org" : "api_key"}, ${key === null ? null : keys[key]}::uuid,
          ${state}, ${ten[k].user}::uuid, 'test')`;
  /** The setter as its caller runs it: own transaction, explicit lock_timeout (spec §5.1). */
  const set = (k: K, state: string, key: keyof typeof keys | null = null, waitMs = 20_000) =>
    withOrg(app, ten[k].org, async (tx) => {
      await tx.execute(sql`select set_config('lock_timeout', ${String(waitMs)}, true)`);
      await tx.execute(setSql(k, state, key));
    });
  const setGlobal = (state: string) =>
    pgx.admin.execute(sql`select set_global_kill_switch(${state}, 'ops:test', 'test')`);
  const one = async <T>(q: SQL) => (await queryRows<T>(pgx.admin, q))[0];
  const attemptsOf = async (a: Queued) =>
    (
      await one<{ n: number }>(
        sql`select count(*)::int as n from publish_attempts where action_id = ${a.id}::uuid`,
      )
    )?.n;
  const execution = async (a: Queued) =>
    (
      await one<{ s: string }>(
        sql`select execution_status as s from actions where id = ${a.id}::uuid`,
      )
    )?.s;
  const claimed = async (at: Date, of: Queued[]) => {
    const got = await claimJobs(app, at, 60, 200);
    return of.map((a) => got.filter((j) => j.actionId === a.id).map((j) => j.kind));
  };

  it("5. each scope: no claim and no attempt for a covered action; others go on; off resumes", async () => {
    const scopes: [string, () => Promise<unknown>, () => Promise<unknown>, boolean[]][] = [
      ["api_key", () => set("A", "on", "A1"), () => set("A", "off", "A1"), [true, false, false]],
      ["org", () => set("A", "on"), () => set("A", "off"), [true, true, false]],
      ["global", () => setGlobal("on"), () => setGlobal("off"), [true, true, true]],
    ];
    for (const [scope, on, off, covered] of scopes) {
      // a1: A with key A1; a2: A with key A2; b1: B. One more of each for the attempt.
      const forClaim = [await queued("A", "A1"), await queued("A", "A2"), await queued("B", "B1")];
      const forAttempt = [
        await queued("A", "A1"),
        await queued("A", "A2"),
        await queued("B", "B1"),
      ];
      await on();
      try {
        expect(await claimed(later(1000), forClaim), scope).toEqual(
          covered.map((c) => (c ? [] : ["dispatch"])),
        );
        for (const [i, a] of forAttempt.entries())
          if (covered[i]) {
            await expectDbError(attempt(a), /kill_switch_active/);
            expect([await attemptsOf(a), await execution(a)], scope).toEqual([0, "QUEUED"]);
          } else {
            await attempt(a);
            expect(await attemptsOf(a), scope).toBe(1);
          }
      } finally {
        await off();
      }
      // Off: the covered jobs are claimed and their attempts accepted.
      expect(await claimed(later(2000), forClaim), scope).toEqual(
        covered.map((c) => (c ? ["dispatch"] : [])),
      );
      for (const [i, a] of forAttempt.entries())
        if (covered[i]) {
          await attempt(a);
          expect(await attemptsOf(a), scope).toBe(1);
        }
    }
    // An insert that is invalid anyway keeps its own error under a switch: "paused" is said
    // only of an attempt that would otherwise be made.
    const idle = await queued("A");
    await set("A", "on");
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(publishAttempts).values({
          orgId: ten.A.org,
          actionId: idle.id,
          attemptNo: 1,
          siteId: idle.siteId,
          postId: idle.postId,
          snapshotHash: idle.snapshotHash,
          startedAt: T0,
        }),
      ),
      /is QUEUED, not DISPATCHING/,
    );
    await set("A", "off");
    // The refusal carries its own SQLSTATE, which the worker reads as "paused" (S3c).
    const a = await queued("A", "A1");
    await set("A", "on");
    const err = await attempt(a).catch((e: unknown) => e);
    await set("A", "off");
    const codes: unknown[] = [];
    for (let e: unknown = err; e instanceof Error; e = e.cause)
      codes.push((e as { code?: unknown }).code);
    expect(codes).toContain("LRW01");
  });

  it("6, 6b, 6c. an insert under way is waited for; one that comes after the setter is stopped; other orgs are not", async () => {
    const [first, second, other] = [await queued("A"), await queued("A"), await queued("B")];
    const open = await holdAttempt(first);
    const on = set("A", "on");
    expect(await pending(on)).toBe(true); // waits for the insert that holds the hold row
    const late = attempt(second); // started after the setter: stopped at the gate
    expect(await pending(late)).toBe(true);
    await soon(attempt(other)); // B is not behind A's gate
    expect(await attemptsOf(other)).toBe(1);
    open.release();
    await open.done;
    await on;
    await expectDbError(late, /kill_switch_active/);
    expect([await attemptsOf(first), await attemptsOf(second)]).toEqual([1, 0]);
    await set("A", "off");

    // The other way round: a setter that holds its locks makes the insert wait, then fail.
    const third = await queued("A");
    const setter = await hold(ten.A.org, (tx) => tx.execute(setSql("A", "on", null)));
    const waiting = attempt(third);
    expect(await pending(waiting)).toBe(true);
    setter.release();
    await setter.done;
    await expectDbError(waiting, /kill_switch_active/);
    await set("A", "off");

    // A key's switch waits behind, and stops, A's inserts only.
    const [a4, a5, b2] = [await queued("A", "A2"), await queued("A", "A2"), await queued("B")];
    const open2 = await holdAttempt(a4);
    const keyOn = set("A", "on", "A1");
    expect(await pending(keyOn)).toBe(true);
    await soon(attempt(b2));
    const behind = attempt(a5);
    expect(await pending(behind)).toBe(true);
    open2.release();
    await open2.done;
    await keyOn;
    await behind; // key A2 is not covered: it gets through once the setter has committed
    expect(await attemptsOf(a5)).toBe(1);
    await set("A", "off", "A1");

    // The global setter waits for every org's open insert and stops every org's new ones.
    const [a6, a7, b3] = [await queued("A"), await queued("A"), await queued("B")];
    const open3 = await holdAttempt(a6);
    const globalOn = setGlobal("on");
    expect(await pending(globalOn)).toBe(true);
    const lateA = attempt(a7);
    const lateB = attempt(b3);
    expect([await pending(lateA), await pending(lateB, 50)]).toEqual([true, true]);
    open3.release();
    await open3.done;
    await globalOn;
    await expectDbError(lateA, /kill_switch_active/);
    await expectDbError(lateB, /kill_switch_active/);
    await setGlobal("off");
  });

  it("6d. a setter that gives up has switched nothing and holds nothing", async () => {
    const [first, second] = [await queued("A"), await queued("A")];
    const before = await one<{ n: number }>(sql`select count(*)::int as n from kill_switches`);
    const open = await holdAttempt(first);
    await expectDbError(set("A", "on", null, 300), /lock timeout/);
    expect(await one<{ n: number }>(sql`select count(*)::int as n from kill_switches`)).toEqual(
      before,
    );
    expect(
      (
        await one<{ s: string | null }>(
          sql`select kill_switch_covering(${ten.A.org}::uuid, null) as s`,
        )
      )?.s,
    ).toBeNull();
    await soon(attempt(second)); // the gate was released
    expect(await attemptsOf(second)).toBe(1);
    open.release();
    await open.done;
    await set("A", "on", null, 300); // the same call once the open transaction has ended
    await set("A", "off");
  });

  it("6a. the locks: created on first use, shared by inserts, not takeable or blockable from outside", async () => {
    const lockRows = async (org: string) =>
      (
        await queryRows<{ k: string }>(
          pgx.admin,
          sql`select scope_key as k from kill_switch_locks where scope_key like ${`org:${org}%`} order by 1`,
        )
      ).map((r) => r.k);
    // C never had a switch: two concurrent first inserts both succeed and create its two rows.
    expect(await lockRows(ten.C.org)).toEqual([]);
    const [c1, c2] = [await queued("C"), await queued("C")];
    await Promise.all([attempt(c1), attempt(c2)]);
    expect([await attemptsOf(c1), await attemptsOf(c2)]).toEqual([1, 1]);
    expect(await lockRows(ten.C.org)).toEqual([`org:${ten.C.org}`]);
    const gates = await queryRows<{ k: string }>(
      pgx.admin,
      sql`select scope_key as k from kill_switch_gates order by 1`,
    );
    const holds = await queryRows<{ k: string }>(
      pgx.admin,
      sql`select scope_key as k from kill_switch_locks order by 1`,
    );
    expect(gates).toEqual(holds); // a gate for every hold row, 'global' and C's included
    expect(gates.map((g) => g.k)).toContain(`org:${ten.C.org}`);

    // While an insert is open it holds the hold rows shared and no gate row.
    const open = await holdAttempt(await queued("A"));
    const nowait = (table: string, key: string, mode: string) =>
      pgx.admin.execute(
        sql.raw(`select 1 from ${table} where scope_key = '${key}' for ${mode} nowait`),
      );
    for (const key of ["global", `org:${ten.A.org}`]) {
      await nowait("kill_switch_gates", key, "update");
      await nowait("kill_switch_locks", key, "share");
      await expectDbError(nowait("kill_switch_locks", key, "update"), /could not obtain lock/);
    }
    open.release();
    await open.done;

    // Advisory locks held by a runtime session delay neither a setter nor a guarded insert.
    const advisory = await hold(null, async (tx) => {
      for (const key of ["global", "gate:global", `org:${ten.A.org}`, `gate:org:${ten.A.org}`])
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${key})), pg_advisory_xact_lock(hashtextextended(${key}, 0)),
                     pg_advisory_xact_lock_shared(hashtext(${`s:${key}`}))`,
        );
    });
    await soon(attempt(await queued("A")));
    await soon(set("A", "on"));
    await soon(set("A", "off"));
    advisory.release();
    await advisory.done;

    // A guarded insert decides on the latest committed state: an older snapshot is refused.
    const rr = await queued("A");
    await expectDbError(
      app.transaction(
        async (tx) => {
          await tx.execute(sql`select set_config('app.org_id', ${ten.A.org}, true)`);
          await attemptIn(tx, rr);
        },
        { isolationLevel: "repeatable read" },
      ),
      /READ COMMITTED/,
    );
    // One guarded insert per transaction: a second pass could meet a waiting setter at the
    // gate while this transaction holds a hold row (a cycle). It is refused, not left to the
    // deadlock detector, and the first attempt is rolled back with the transaction.
    const [two1, two2] = [await queued("A"), await queued("B")];
    await expectDbError(
      withOrg(app, ten.A.org, async (tx) => {
        await attemptIn(tx, two1);
        await tx.execute(sql`select set_config('app.org_id', ${ten.B.org}, true)`);
        await attemptIn(tx, two2);
      }),
      /one guarded insert per transaction/,
    );
    expect([await attemptsOf(two1), await attemptsOf(two2)]).toEqual([0, 0]);
    // A refused insert in a savepoint leaves no mark: the next one in the same transaction passes.
    await set("A", "on", "A1");
    const [covered, free] = [await queued("A", "A1"), await queued("A", "A2")];
    await withOrg(app, ten.A.org, async (tx) => {
      await expectDbError(
        tx.transaction((sp) => attemptIn(sp, covered)),
        /kill_switch_active/,
      );
      await attemptIn(tx, free);
    });
    await set("A", "off", "A1");
    expect([await attemptsOf(covered), await attemptsOf(free)]).toEqual([0, 1]);
    // The owner's functions refuse to pass a scope whose gate or hold row is missing.
    await expectDbError(
      pgx.admin.execute(
        sql`select kill_switch_pass_scope('org:00000000-0000-0000-0000-00000000dead')`,
      ),
      /gate row of org:00000000-0000-0000-0000-00000000dead is missing/,
    );
    // Still nothing for a runtime role on the lock tables (S3a), gates included.
    for (const q of [
      sql`select 1 from kill_switch_gates where scope_key = 'global' for update`,
      sql`select 1 from kill_switch_gates`,
      sql`insert into kill_switch_gates values ('org:00000000-0000-0000-0000-000000000000')`,
      sql`delete from kill_switch_gates`,
      sql`select kill_switch_pass(${ten.A.org}::uuid)`,
    ])
      await expectDbError(app.execute(q), /permission denied/);
  });

  it("7. a lease that expires under a switch still goes to reconciliation (rule 5 is not suspended)", async () => {
    const a = await queued("A");
    expect(await claimed(later(1000), [a])).toEqual([["dispatch"]]);
    await attempt(a); // the attempt exists: the write may have happened
    await set("A", "on");
    try {
      // Only dispatch is stopped: with reconciles left to another worker, the reconcile job
      // of this covered action is created and stays queued; a worker that runs them gets it.
      const got = await claimJobs(app, later(120_000), 60, 200, ["dispatch"]);
      expect(got.filter((j) => j.actionId === a.id)).toEqual([]);
      expect(await execution(a)).toBe("UNKNOWN");
      expect(await claimed(later(121_000), [a])).toEqual([["reconcile"]]);
      // A claimed dispatch with NO attempt (the worker paused on LRW01) is not handed out again.
      const paused = await queued("A");
      await set("A", "off");
      expect(await claimed(later(130_000), [paused])).toEqual([["dispatch"]]);
      await set("A", "on");
      expect(await claimed(later(300_000), [paused])).toEqual([[]]);
      // … and it is queued again, not left claimed with a token nobody holds: so the action
      // can still be cancelled (or expire) while the switch is on (ADR-008 §2.5).
      expect(
        await queryRows<{ status: string }>(
          pgx.admin,
          sql`select status from ${jobs} where action_id = ${paused.id}::uuid and kind = 'dispatch'`,
        ),
      ).toEqual([{ status: "queued" }]);
      const stopped = await queued("A");
      expect(await claimed(later(301_000), [stopped])).toEqual([[]]);
      await withOrg(app, ten.A.org, (tx) =>
        cancelAction(tx, { orgId: ten.A.org, userId: ten.A.user }, stopped.id, later(302_000)),
      );
      expect(
        (
          await one<{ s: string }>(
            sql`select authorization_status as s from actions where id = ${stopped.id}::uuid`,
          )
        )?.s,
      ).toBe("CANCELLED");
      expect(
        await queryRows(
          pgx.admin,
          sql`select 1 from ${jobs} where action_id = ${paused.id}::uuid and kind = 'reconcile'`,
        ),
      ).toHaveLength(0);
      await set("A", "off");
      expect(await claimed(later(310_000), [paused])).toEqual([["dispatch"]]);
    } finally {
      await set("A", "off");
    }
  });

  it("7b. claim_jobs never waits for a job row another transaction holds (review of #496, F1)", async () => {
    const paused = await queued("A");
    expect(await claimed(later(1000), [paused])).toEqual([["dispatch"]]);
    await set("A", "on");
    try {
      const other = await queued("B");
      // A worker transaction still holds the row of the covered job whose lease has expired.
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let started!: () => void;
      const ready = new Promise<void>((r) => (started = r));
      const holder = pgx.admin.transaction(async (tx) => {
        await tx.execute(
          sql`select 1 from ${jobs} where action_id = ${paused.id}::uuid and kind = 'dispatch' for update`,
        );
        started();
        await gate;
      });
      holder.catch(() => undefined);
      await ready;
      try {
        // Under a lock_timeout: waiting for the held row would fail the call.
        const got = await soon(
          app.transaction(async (tx) => {
            await tx.execute(sql`select set_config('lock_timeout', '300', true)`);
            return claimJobs(tx, later(300_000), 60, 200, ["dispatch"]);
          }),
        );
        expect(got.filter((j) => j.actionId === other.id).map((j) => j.kind)).toEqual(["dispatch"]);
        expect(got.filter((j) => j.actionId === paused.id)).toEqual([]);
      } finally {
        release();
        await holder;
      }
    } finally {
      await set("A", "off");
    }
  });

  it("6e. the one-pass mark cannot be reset by the session, and a setter refuses a transaction that passed (review of #496, F2)", async () => {
    const [first, second] = [await queued("A"), await queued("A")];
    // The session resets the setting that used to be the mark: the second insert is still refused.
    await expectDbError(
      withOrg(app, ten.A.org, async (tx) => {
        await attemptIn(tx, first);
        await tx.execute(sql`select set_config('levyrail.kill_switch_passed', 'off', true)`);
        await attemptIn(tx, second);
      }),
      /one guarded insert per transaction/,
    );
    expect([await attemptsOf(first), await attemptsOf(second)]).toEqual([0, 0]);
    // A transaction that made a guarded insert does not set a switch: its hold row against a
    // setter's gate is the cycle the single pass avoids.
    await expectDbError(
      withOrg(app, ten.A.org, async (tx) => {
        await attemptIn(tx, first);
        await tx.execute(setSql("A", "on", null));
      }),
      /not set in a transaction that made a guarded insert/,
    );
    expect(await attemptsOf(first)).toBe(0);
    expect(
      (
        await one<{ c: string | null }>(
          sql`select kill_switch_covering(${ten.A.org}::uuid, null) as c`,
        )
      )?.c ?? null,
    ).toBeNull();
  });
});
