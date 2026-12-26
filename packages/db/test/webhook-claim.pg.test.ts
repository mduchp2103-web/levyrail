// ADR-028 §2.5 (the claim), AC-D3, AC-D7, AC-D8 and AC-D11, on a real PostgreSQL: a claim is the
// record of the attempt, a lease that ends is `unknown`, an inactive endpoint is never called, and
// one org takes at most 20 in flight. Two orgs, so one cannot starve or close the other.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  type Db,
  claimDueDeliveriesAt,
  claimDueDeliveries,
  enqueueEvent,
  kekFromBytes,
  outboxDeliveries,
  registerWebhookEndpoint,
  setWebhookEndpointActive,
  uuidv7,
  withOrg,
} from "../src/index.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

const kek = kekFromBytes(randomBytes(32));
const t0 = new Date("2026-12-17T10:00:00Z");
const at = (ms: number) => new Date(t0.getTime() + ms);

describePg("claim_due_deliveries (real Postgres, ADR-028 §2.5)", () => {
  let pgx: FreshPostgres;
  let app: Db;

  // A fresh database per case: a claim works across orgs, so another case's due rows would be claimed.
  beforeEach(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterEach(async () => {
    await pgx.close();
  });

  /** An org with one endpoint and `n` events queued at t0. */
  async function org(name: string, n: number) {
    const id = await createOrg(pgx.admin, name);
    const user = await createUser(pgx.admin, id);
    const ep = await withOrg(app, id, (tx) =>
      registerWebhookEndpoint(
        tx,
        kek,
        id,
        `https://${name.toLowerCase()}.example/h`,
        ["com.levyrail.tax.determined"],
        user,
      ),
    );
    await withOrg(app, id, async (tx) => {
      for (let i = 0; i < n; i++)
        await enqueueEvent(tx, id, { id: uuidv7(), type: "com.levyrail.tax.determined" }, t0);
    });
    return { id, user, endpoint: ep.id };
  }
  const rows = (orgId: string) =>
    withOrg(app, orgId, (tx) => tx.select().from(outboxDeliveries)).then((r) =>
      r.sort((a, b) => a.seq - b.seq),
    );

  it("a claim is never claimed again: a lapsed lease closes it unknown, lease_lost (AC-D3)", async () => {
    const o = await org("Lease", 1);
    const [c] = await claimDueDeliveriesAt(pgx.admin, 10, t0);
    expect(c).toMatchObject({ orgId: o.id, seq: 1, attempt: 1 });
    // Inside the 120 seconds nothing is due.
    expect(await claimDueDeliveriesAt(pgx.admin, 10, at(119_000))).toEqual([]);
    expect((await rows(o.id)).map((r) => r.status)).toEqual(["pending", "claimed"]);
    // After it, the claim is closed, not handed out again, now or later.
    expect(await claimDueDeliveriesAt(pgx.admin, 10, at(121_000))).toEqual([]);
    expect(await claimDueDeliveriesAt(pgx.admin, 10, at(3_600_000))).toEqual([]);
    const after = await rows(o.id);
    expect(after.map((r) => [r.seq, r.status, r.error, r.attempt])).toEqual([
      [0, "pending", null, 0],
      [1, "claimed", null, 1],
      [2, "unknown", "lease_lost", 1],
    ]);
    // The worker that comes back late writes at seq 2: the unique key says "already closed".
    await expectDbError(
      withOrg(app, o.id, (tx) =>
        tx.insert(outboxDeliveries).values({
          orgId: o.id,
          outboxEventId: c?.outboxEventId ?? "",
          endpointId: o.endpoint,
          seq: 2,
          attempt: 1,
          status: "delivered",
          statusCode: 204,
          deliveredAt: at(122_000),
        }),
      ),
      /outbox_deliveries_event_endpoint_seq_key|duplicate key/,
    );
  });

  it("the runtime roles claim on the database clock and cannot name a time (S1 of the review)", async () => {
    const o = await org("Clock", 1);
    // The app and the worker role may call the wrapper; the `_at` variant is owner only.
    for (const role of [pgx.app, pgx.worker]) {
      await expectDbError(
        claimDueDeliveriesAt(role, 10, t0),
        /permission denied for function claim_due_deliveries_at/,
      );
    }
    const claims = await claimDueDeliveries(pgx.worker, 10);
    expect(claims.map((c) => c.orgId)).toEqual([o.id]);
    const claimed = (await rows(o.id)).find((r) => r.status === "claimed");
    // The lease ends 120 seconds after the database's own clock, not after a caller's.
    const lease = (claimed?.nextAttemptAt?.getTime() ?? 0) - Date.now();
    expect(lease).toBeGreaterThan(110_000);
    expect(lease).toBeLessThanOrEqual(120_000);
  });

  it("the lease is a constant of the function: it takes no lease argument (AC-D11)", async () => {
    await expectDbError(
      pgx.admin.execute(
        sql`select * from claim_due_deliveries_at(10, ${t0.toISOString()}::timestamptz, 1)`,
      ),
      /function claim_due_deliveries_at\(integer, timestamp with time zone, integer\) does not exist/,
    );
    // And a claim lasts 120 seconds whatever the caller wants.
    const o = await org("Constant2", 1);
    await claimDueDeliveriesAt(pgx.admin, 1, at(1_000_000));
    const claimed = (await rows(o.id)).find((r) => r.status === "claimed");
    expect(claimed?.nextAttemptAt?.getTime()).toBe(at(1_000_000 + 120_000).getTime());
  });

  it("a delivery of an endpoint switched off is closed failed, endpoint_inactive, with no claim (AC-D7)", async () => {
    const off = await org("Off", 2);
    const on = await org("On", 1);
    await withOrg(app, off.id, (tx) => setWebhookEndpointActive(tx, off.endpoint, off.user, false));
    const claims = await claimDueDeliveriesAt(pgx.admin, 10, at(10_000));
    expect(claims.map((c) => c.orgId)).toEqual([on.id]);
    const closed = (await rows(off.id)).filter((r) => r.seq === 1);
    expect(closed).toHaveLength(2);
    for (const r of closed)
      expect([r.status, r.error, r.attempt, r.nextAttemptAt]).toEqual([
        "failed",
        "endpoint_inactive",
        0,
        null,
      ]);
    expect((await rows(off.id)).some((r) => r.status === "claimed")).toBe(false);
    // Switched on again later, only a new event is claimed; the closed ones stay closed.
    await withOrg(app, off.id, (tx) => setWebhookEndpointActive(tx, off.endpoint, off.user, true));
    expect(await claimDueDeliveriesAt(pgx.admin, 10, at(20_000))).toEqual([]);
    await withOrg(app, off.id, (tx) =>
      enqueueEvent(tx, off.id, { id: uuidv7(), type: "com.levyrail.tax.determined" }, at(30_000)),
    );
    const fresh = await claimDueDeliveriesAt(pgx.admin, 10, at(30_000));
    expect(fresh.map((c) => [c.orgId, c.seq])).toEqual([[off.id, 1]]);
  });

  it("an org has at most 20 in flight, and another org is still served (AC-D8)", async () => {
    const big = await org("Big", 30);
    const small = await org("Small", 1);
    const first = await claimDueDeliveriesAt(pgx.admin, 100, t0);
    expect(first.filter((c) => c.orgId === big.id)).toHaveLength(20);
    expect(first.filter((c) => c.orgId === small.id)).toHaveLength(1);
    // 20 are in flight and 10 are due: a page of 5 takes none of Big's, but a later org still gets in.
    const late = await org("Late", 1);
    const second = await claimDueDeliveriesAt(pgx.admin, 5, at(1_000));
    expect(second.map((c) => c.orgId)).toEqual([late.id]);
    // The lease ends, the 20 are closed unknown, and the other 10 are due again.
    const third = await claimDueDeliveriesAt(pgx.admin, 100, at(125_000));
    expect(third.filter((c) => c.orgId === big.id)).toHaveLength(10);
    const unknowns = (await rows(big.id)).filter((r) => r.status === "unknown");
    expect(unknowns).toHaveLength(20);
    expect(unknowns.every((r) => r.error === "lease_lost")).toBe(true);
  });

  it("concurrent claims never pass the cap together", async () => {
    const o = await org("Race", 40);
    const other = await org("Calm", 3);
    const batches = await Promise.all(
      Array.from({ length: 6 }, () => claimDueDeliveriesAt(pgx.admin, 15, at(500_000))),
    );
    const mine = batches.flat().filter((c) => c.orgId === o.id);
    // Exactly the cap: not more (two claims never pass it together) and not less (a claim that
    // meets another waits for its lock; it does not skip the org).
    expect(mine).toHaveLength(20);
    expect(new Set(mine.map((c) => c.outboxEventId)).size).toBe(mine.length);
    expect(
      (await rows(o.id)).filter((r) => r.status === "claimed" && r.nextAttemptAt !== null),
    ).toHaveLength(mine.length);
    // The same two checks for the org that was not busy: all three, once each.
    const calm = batches.flat().filter((c) => c.orgId === other.id);
    expect(new Set(calm.map((c) => c.outboxEventId)).size).toBe(calm.length);
    expect(calm).toHaveLength(3);
    // The cap is full: a later claim takes nothing more of this org.
    const rest = (await claimDueDeliveriesAt(pgx.admin, 100, at(501_000))).filter(
      (c) => c.orgId === o.id,
    );
    expect(rest).toEqual([]);
  });

  it("an org that became due after the locks were taken is left to the next claim (AC-D8)", async () => {
    const held = await org("Held", 1);
    // Another connection holds Held's claim lock, so the claim below waits for it after it has
    // listed its orgs. Meanwhile "Late" gets 30 due deliveries: it has no lock in that claim.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = pgx.admin.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${"outbox_deliveries:" + held.id}, 0))`,
      );
      await gate;
    });
    let waiting = 0;
    for (let i = 0; i < 400 && waiting === 0; i++) {
      // The holder has taken the lock when a probe cannot: poll until it is held.
      const r: unknown = await pgx.admin.execute(
        sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and granted`,
      );
      waiting = (r as { rows: { n: number }[] }).rows[0]?.n ?? 0;
      if (waiting === 0) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const claim = claimDueDeliveriesAt(pgx.admin, 100, at(10_000));
    for (let i = 0; i < 400; i++) {
      const r: unknown = await pgx.admin.execute(
        sql`select count(*)::int as n from pg_stat_activity
             where datname = current_database() and wait_event_type = 'Lock'`,
      );
      if (((r as { rows: { n: number }[] }).rows[0]?.n ?? 0) > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const late = await org("Late2", 30);
    release();
    await holder;
    const mine = await claim;
    expect(mine.map((c) => c.orgId)).toEqual([held.id]);
    // The next claim takes the late org, up to its cap.
    const next = await claimDueDeliveriesAt(pgx.admin, 100, at(11_000));
    expect(next.filter((c) => c.orgId === late.id)).toHaveLength(20);
  });

  it("the function closes only what is past its lease and never touches another org's rows", async () => {
    const a = await org("TwoA", 1);
    const b = await org("TwoB", 1);
    await claimDueDeliveriesAt(pgx.admin, 10, at(2_000_000));
    // Org B's claim is made later: its lease has not ended when A's has.
    const lateB = await org("TwoLate", 1);
    await claimDueDeliveriesAt(pgx.admin, 10, at(2_100_000));
    await claimDueDeliveriesAt(pgx.admin, 10, at(2_000_000 + 125_000));
    expect((await rows(a.id)).at(-1)?.status).toBe("unknown");
    expect((await rows(b.id)).at(-1)?.status).toBe("unknown");
    const l = await rows(lateB.id);
    expect(l.at(-1)?.status).toBe("claimed");
    expect(l.at(-1)?.seq).toBe(1);
    // Each org sees only its own rows.
    expect((await rows(a.id)).every((r) => r.orgId === a.id)).toBe(true);
  });
});
