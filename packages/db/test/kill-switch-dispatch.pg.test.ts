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
/** Whether `p` settles within `ms` — "pending" means it is waiting for a lock. */
const within = async (p: Promise<unknown>, ms = 400): Promise<"settled" | "pending"> =>
  Promise.race([
    p.then(
      () => "settled" as const,
      () => "settled" as const,
    ),
    sleep(ms).then(() => "pending" as const),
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
    expect(await within(on)).toBe("pending"); // waits for the insert that holds the hold row
    const late = attempt(second); // started after the setter: stopped at the gate
    expect(await within(late)).toBe("pending");
    expect(await within(attempt(other))).toBe("settled"); // B is not behind A's gate
    expect(await attemptsOf(other)).toBe(1);
    open.release();
    await open.done;
    await on;
    await expectDbError(late, /kill_switch_active/);
    expect([await attemptsOf(first), await attemptsOf(second)]).toEqual([1, 0]);
    // The attempt that was under way committed before the switch.
    const order = await one<{ ok: boolean }>(
      sql`select (select xmin::text::bigint from publish_attempts where action_id = ${first.id}::uuid)
               < (select max(xmin::text::bigint) from kill_switches where org_id = ${ten.A.org}::uuid) as ok`,
    );
    expect(order?.ok).toBe(true);
    await set("A", "off");

    // The other way round: a setter that holds its locks makes the insert wait, then fail.
    const third = await queued("A");
    const setter = await hold(ten.A.org, (tx) => tx.execute(setSql("A", "on", null)));
    const waiting = attempt(third);
    expect(await within(waiting)).toBe("pending");
    setter.release();
    await setter.done;
    await expectDbError(waiting, /kill_switch_active/);
    await set("A", "off");

    // A key's switch waits behind, and stops, A's inserts only.
    const [a4, a5, b2] = [await queued("A", "A2"), await queued("A", "A2"), await queued("B")];
    const open2 = await holdAttempt(a4);
    const keyOn = set("A", "on", "A1");
    expect(await within(keyOn)).toBe("pending");
    expect(await within(attempt(b2))).toBe("settled");
    const behind = attempt(a5);
    expect(await within(behind)).toBe("pending");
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
    expect(await within(globalOn)).toBe("pending");
    const lateA = attempt(a7);
    const lateB = attempt(b3);
    expect([await within(lateA), await within(lateB, 50)]).toEqual(["pending", "pending"]);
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
    expect(await within(attempt(second))).toBe("settled"); // the gate was released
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
    expect(await lockRows(ten.C.org)).toEqual([`org:${ten.C.org}`, `org:${ten.C.org}:gate`]);

    // While an insert is open it holds the hold rows shared and no gate row.
    const open = await holdAttempt(await queued("A"));
    const nowait = (key: string, mode: string) =>
      pgx.admin.execute(
        sql.raw(`select 1 from kill_switch_locks where scope_key = '${key}' for ${mode} nowait`),
      );
    for (const key of ["global:gate", `org:${ten.A.org}:gate`]) await nowait(key, "update");
    for (const key of ["global", `org:${ten.A.org}`]) {
      await nowait(key, "share");
      await expectDbError(nowait(key, "update"), /could not obtain lock/);
    }
    open.release();
    await open.done;

    // Advisory locks held by a runtime session delay neither a setter nor a guarded insert.
    const advisory = await hold(null, async (tx) => {
      for (const key of ["global", "global:gate", `org:${ten.A.org}`, `org:${ten.A.org}:gate`])
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${key})), pg_advisory_xact_lock(hashtextextended(${key}, 0)),
                     pg_advisory_xact_lock_shared(hashtext(${`s:${key}`}))`,
        );
    });
    expect(await within(attempt(await queued("A")))).toBe("settled");
    expect(await within(set("A", "on"))).toBe("settled");
    expect(await within(set("A", "off"))).toBe("settled");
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
    // Still nothing for a runtime role on the lock table (S3a), gate rows included.
    for (const q of [
      sql`select 1 from kill_switch_locks where scope_key = 'global:gate' for update`,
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
      expect(await claimed(later(120_000), [a])).toEqual([["reconcile"]]);
      expect(await execution(a)).toBe("UNKNOWN");
      // A claimed dispatch with NO attempt (the worker paused on LRW01) is not handed out again.
      const paused = await queued("A");
      await set("A", "off");
      expect(await claimed(later(130_000), [paused])).toEqual([["dispatch"]]);
      await set("A", "on");
      expect(await claimed(later(300_000), [paused])).toEqual([[]]);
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
});
