// REAL POSTGRES: migration 0060 (ADR-009 §2.4, §2.5; docs/debut/f6-x402-wallet-limit-spec.md §7
// items 2 to 7) under role levyrail_app. Every case makes its own two tenants (A, B), each with
// its own agent, user, budget and agent keys; both use the SAME two wallet addresses.
import { createRegistry } from "@levyrail/actions-core";
import { x402PaymentAdapter } from "@levyrail/x402-payment";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ActionError,
  type Db,
  type WalletLimitInput,
  type X402ReportedPayment,
  WalletLimitInvalid,
  WalletRefused,
  actions,
  cancelAction,
  decideApproval,
  issueExecutionToken,
  listWalletLimits,
  proposeGenericAction,
  reportExecutionResult,
  setWalletLimit,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant, reportDelegated } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const BASE = "eip155:8453";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const SEPOLIA = "eip155:84532";
const USDC_SEPOLIA = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const W1 = "0x1111111111111111111111111111111111111111";
const W2 = "0x4444444444444444444444444444444444444444";
const SHOP = "0x2222222222222222222222222222222222222222";
const OTHER = "0x3333333333333333333333333333333333333333";
const registry = createRegistry([x402PaymentAdapter]);
const HOUR = 3_600_000;

describePg("x402 wallet limits and the spend ledger (0060, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  const pair = async (): Promise<[DelegatedTenant, DelegatedTenant]> => {
    const k = String(++n);
    return [
      await delegatedTenant(pgx, `WaA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `WaB${k}`, 1_000_000n),
    ];
  };
  const limit = (
    t: DelegatedTenant,
    over: Partial<WalletLimitInput> & { userId?: string; org?: string } = {},
  ) =>
    setWalletLimit(app, over.org ?? t.org, over.userId ?? t.user, {
      network: BASE,
      asset: USDC,
      wallet: W1,
      maxPerPayment: null,
      maxPerDay: null,
      maxPerMonth: null,
      allowedRecipients: null,
      ...over,
    });
  interface Pay {
    wallet?: string;
    network?: string;
    asset?: string;
    payTo?: string;
    idem?: string;
  }
  /** A proposal of `amount` atomic units by tenant `t`; the org has no policy, so it waits for approval. */
  const pay = (t: DelegatedTenant, amount: bigint, o: Pay = {}, db: Db = app) => {
    const now = new Date();
    return withOrg(db, t.org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: t.org, agentId: t.agent },
        {
          idempotencyKey: o.idem ?? `pay-${String(++n)}`,
          type: "x402.payment",
          payload: {
            wallet: o.wallet ?? W1,
            network: o.network ?? BASE,
            asset: o.asset ?? USDC,
            pay_to: o.payTo ?? SHOP,
            amount: amount.toString(),
            resource: "https://api.example.com/v1/report",
          },
          estimate: { amount_micros: "0", currency: "USD" },
          expiresAt: new Date(now.getTime() + HOUR),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: t.keys[0],
        },
        now,
      ),
    );
  };
  const refused = async (p: Promise<unknown>): Promise<WalletRefused> => {
    try {
      await p;
    } catch (e) {
      if (e instanceof WalletRefused) return e;
      throw e;
    }
    throw new Error("the proposal was admitted");
  };
  const count = async (table: string, org: string) =>
    Number(
      (
        await queryRows<{ n: string }>(
          pgx.admin,
          sql`select count(*)::text as n from ${sql.identifier(table)} where org_id = ${org}::uuid`,
        )
      )[0]?.n,
    );
  const written = async (org: string) => ({
    actions: await count("actions", org),
    events: await count("action_events", org),
    holds: await count("cost_reservations", org),
    spend: await count("wallet_spend", org),
  });
  const states = async (action: string) =>
    (
      await queryRows<{ kind: string; counted_amount: string | null }>(
        pgx.admin,
        sql`select kind, counted_amount::text from wallet_spend_events
            where action_id = ${action}::uuid order by recorded_at, kind`,
      )
    ).map((r) => (r.counted_amount === null ? r.kind : `${r.kind}:${r.counted_amount}`));
  const hashOf = async (t: DelegatedTenant, action: string) =>
    (
      await withOrg(app, t.org, (tx) =>
        tx
          .select({ h: actions.snapshotHash })
          .from(actions)
          .where(sql`${actions.id} = ${action}`),
      )
    )[0]?.h ?? "";
  const decide = async (t: DelegatedTenant, action: string, decision: "approve" | "reject") =>
    withOrg(app, t.org, async (tx) =>
      decideApproval(
        tx,
        { orgId: t.org, userId: t.user },
        action,
        { decision, snapshotHash: await hashOf(t, action) },
        new Date(),
      ),
    );
  /** Approves, issues the token and reports `outcome`. */
  const run = async (
    t: DelegatedTenant,
    action: string,
    outcome: "succeeded" | "failed" | "unknown",
    approve = true,
    x402?: X402ReportedPayment,
  ) => {
    if (approve) await decide(t, action, "approve");
    const tokenId = crypto.randomUUID();
    const tokenHash = hex(`token:${action}`);
    await withOrg(app, t.org, (tx) =>
      issueExecutionToken(tx, {
        actionId: action,
        tokenId,
        apiKeyId: t.keys[0],
        kid: "k1",
        tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${action}`,
      }),
    );
    if (x402 !== undefined) {
      // 0071: a succeeded report of an x402.payment carries the block (ADR-009 §2.6).
      await withOrg(app, t.org, (tx) =>
        reportExecutionResult(tx, {
          actionId: action,
          tokenId,
          tokenHash,
          apiKeyId: t.keys[0],
          outcome,
          externalActionId: x402.transaction,
          cost: { state: "unknown" },
          idempotencyKey: `report:${action}`,
          fingerprint: hex(`body:${action}`),
          x402,
        }),
      );
      return;
    }
    await reportDelegated(
      app,
      { org: t.org, key: t.keys[0], action, op: "", tokenId, tokenHash },
      outcome,
    );
  };
  /** What the agent says it paid: the approved payment of `amount` from W1. */
  const paidBlock = (amount: bigint): X402ReportedPayment => ({
    network: BASE,
    asset: USDC,
    payer: W1,
    payTo: SHOP,
    amount,
    transaction: `0x${"ab".repeat(32)}`,
  });
  it("refuses a wallet nobody set limits for, and writes nothing; A's row never admits B", async () => {
    const [a, b] = await pair();
    const before = await written(a.org);
    const r = await refused(pay(a, 1n));
    expect([r.code, r.limit, r.held]).toEqual(["wallet_not_registered", null, null]);
    expect(r).toBeInstanceOf(ActionError);
    expect(await written(a.org)).toEqual(before);

    await limit(a); // the same address, registered by A only
    await limit(a, { wallet: W2, maxPerPayment: 5n });
    expect((await pay(a, 1n)).created).toBe(true);
    const beforeB = await written(b.org);
    expect((await refused(pay(b, 1n))).code).toBe("wallet_not_registered");
    expect((await refused(pay(b, 1n, { wallet: W2 }))).code).toBe("wallet_not_registered");
    expect(await written(b.org)).toEqual(beforeB);
    // Another asset of the same wallet is another row (spec §3): not registered.
    expect((await refused(pay(a, 1n, { network: SEPOLIA, asset: USDC_SEPOLIA }))).code).toBe(
      "wallet_not_registered",
    );
  });

  it("admits a payment at each limit and refuses one atomic unit above it", async () => {
    const [a, b] = await pair();
    await limit(a, { maxPerPayment: 100n, maxPerDay: 250n, maxPerMonth: 300n });
    await limit(a, { wallet: W2, maxPerPayment: 100n, maxPerDay: 250n, maxPerMonth: 300n });
    await limit(b, { maxPerPayment: 7n, maxPerDay: 7n, maxPerMonth: 7n });
    const before = await written(a.org);
    const over = await refused(pay(a, 101n));
    expect([over.code, over.limit, over.held]).toEqual([
      "wallet_limit_exceeded",
      "per_payment",
      null,
    ]);
    expect(await written(a.org)).toEqual(before);

    const first = await pay(a, 100n);
    await pay(a, 100n);
    const day = await refused(pay(a, 51n));
    // `held` is this wallet's own pending amount: never W2's, never tenant B's.
    expect([day.limit, day.held]).toEqual(["per_day", 200n]);
    await pay(a, 50n); // exactly the day's limit
    expect((await refused(pay(a, 1n))).limit).toBe("per_day");
    // The other wallet of A and the same wallet of B have their own totals.
    expect((await pay(a, 100n, { wallet: W2 })).created).toBe(true);
    expect((await pay(b, 7n)).created).toBe(true);
    expect((await refused(pay(b, 1n))).held).toBe(7n);

    const [row] = await queryRows<{
      amount: string;
      counted_day: string;
      today: string;
      snap: unknown;
    }>(
      pgx.admin,
      sql`select amount::text, counted_day::text, (clock_timestamp() at time zone 'UTC')::date::text as today,
                 limit_snapshot as snap from wallet_spend where action_id = ${first.actionId}::uuid`,
    );
    expect(row?.amount).toBe("100");
    expect(row?.counted_day).toBe(row?.today);
    expect(row?.snap).toEqual({
      max_per_payment: "100",
      max_per_day: "250",
      max_per_month: "300",
      left_today: "150",
      left_this_month: "200",
    });
    expect(await states(first.actionId)).toEqual(["HELD"]);
  });

  it("counts an amount in the UTC day and month of its token only", async () => {
    const [a, b] = await pair();
    await limit(a, { maxPerDay: 100n });
    await limit(a, { wallet: W2, maxPerMonth: 150n });
    await limit(b, { maxPerDay: 100n });
    // A hold of an earlier day, as the ledger would hold it: the owner rewrites the day of a
    // fresh row (the runtime role cannot; the table is append-only for everyone else).
    const backdated = async (t: DelegatedTenant, wallet: string, amount: bigint, day: string) => {
      const p = await pay(t, 1n, { wallet });
      await pgx.admin.execute(
        sql`alter table wallet_spend disable trigger wallet_spend_append_only`,
      );
      await pgx.admin.execute(
        sql`update wallet_spend set amount = ${amount.toString()}::numeric, counted_day = ${sql.raw(day)}
            where action_id = ${p.actionId}::uuid`,
      );
      await pgx.admin.execute(
        sql`alter table wallet_spend enable trigger wallet_spend_append_only`,
      );
      // Its token is of that day too: until then an amount counts in the current day (ADR-009 §2.4b).
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`insert into execution_tokens (id, org_id, action_id, snapshot_hash, reservation_id, api_key_id,
                  kid, token_hash, idempotency_key, issued_at, expires_at, wallet_day)
                select gen_random_uuid(), a.org_id, a.id, a.snapshot_hash, r.id, ${t.keys[0]}::uuid, 'k1',
                  encode(sha256(a.id::text::bytea), 'hex'), 'backdated', date_trunc('second', now()),
                  date_trunc('second', now()) + interval '5 minutes', ${sql.raw(day)}
                  from actions a join model_operations o on o.action_id = a.id
                  join cost_reservations r on r.operation_id = o.id where a.id = ${p.actionId}::uuid`,
        );
      });
    };
    const today = `(clock_timestamp() at time zone 'UTC')::date`;
    // Yesterday is full and still only held (an unknown stays in its day): today starts empty.
    await backdated(a, W1, 100n, `${today} - 1`);
    await pay(a, 100n);
    expect((await refused(pay(a, 1n))).held).toBe(100n);
    // The last day of last month is full: this month starts empty.
    await backdated(
      a,
      W2,
      150n,
      `(date_trunc('month', ${today}::timestamp) - interval '1 day')::date`,
    );
    await pay(a, 150n, { wallet: W2 });
    const month = await refused(pay(a, 1n, { wallet: W2 }));
    expect([month.limit, month.held]).toEqual(["per_month", 150n]);
    // B, with the same wallet address and limit, is untouched by A's days.
    expect((await pay(b, 100n)).created).toBe(true);
    const mine = await withOrg(app, a.org, (tx) => listWalletLimits(tx, a.org));
    // W1's month also holds yesterday's amount unless yesterday was last month: not asserted.
    expect(mine.data.map((w) => [w.wallet, w.totals.heldToday])).toEqual([
      [W1, 100n],
      [W2, 150n],
    ]);
    expect(mine.data[1]?.totals.heldThisMonth).toBe(150n);
    expect(mine.more).toBe(false);
  });

  it("counts two assets of one wallet apart", async () => {
    const [a] = await pair();
    await limit(a, { maxPerDay: 10n });
    await limit(a, { network: SEPOLIA, asset: USDC_SEPOLIA, maxPerDay: 10n });
    await pay(a, 10n);
    expect((await pay(a, 10n, { network: SEPOLIA, asset: USDC_SEPOLIA })).created).toBe(true);
    expect((await refused(pay(a, 1n))).limit).toBe("per_day");
  });

  it.each(["read committed", "repeatable read"] as const)(
    "admits exactly one of two concurrent proposals that fit only once (%s)",
    async (isolationLevel) => {
      const [a, b] = await pair();
      await limit(a, { maxPerDay: 10n });
      await limit(b, { maxPerDay: 10n });
      const now = new Date();
      const one = (t: DelegatedTenant, idem: string) =>
        app.transaction(
          async (tx) => {
            await tx.execute(sql`select set_config('app.org_id', ${t.org}, true)`);
            return proposeGenericAction(
              tx,
              { orgId: t.org, agentId: t.agent },
              {
                idempotencyKey: idem,
                type: "x402.payment",
                payload: {
                  wallet: W1,
                  network: BASE,
                  asset: USDC,
                  pay_to: SHOP,
                  amount: "6",
                  resource: "https://api.example.com/v1/report",
                },
                estimate: { amount_micros: "0", currency: "USD" },
                expiresAt: new Date(now.getTime() + HOUR),
                maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
                registry,
                refuseUnderKillSwitch: true,
                apiKeyId: t.keys[0],
              },
              now,
            );
          },
          { isolationLevel },
        );
      const results = await Promise.allSettled([
        one(a, "c1"),
        one(a, "c2"),
        one(a, "c3"),
        one(b, "c1"),
      ]);
      expect(results.slice(0, 3).filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results[3].status).toBe("fulfilled");
      expect(await count("wallet_spend", a.org)).toBe(1);
      expect(await count("actions", a.org)).toBe(1);
    },
  );

  it("refuses a recipient that is not on the wallet's list", async () => {
    const [a, b] = await pair();
    await limit(a, { allowedRecipients: [SHOP.toUpperCase().replace("0X", "0x")] });
    await limit(a, { wallet: W2, allowedRecipients: [] });
    await limit(b, { allowedRecipients: [OTHER] });
    expect((await pay(a, 1n)).created).toBe(true);
    const before = await written(a.org);
    const r = await refused(pay(a, 1n, { payTo: OTHER }));
    expect([r.code, r.limit, r.held]).toEqual(["wallet_recipient_not_allowed", null, null]);
    expect((await refused(pay(a, 1n, { wallet: W2 }))).code).toBe("wallet_recipient_not_allowed");
    expect(await written(a.org)).toEqual(before);
    expect((await pay(b, 1n, { payTo: OTHER })).created).toBe(true);
  });

  it("a wallet with zero limits pays nothing", async () => {
    const [a] = await pair();
    await limit(a, { maxPerPayment: 0n, maxPerDay: 0n, maxPerMonth: 0n });
    expect((await refused(pay(a, 1n))).limit).toBe("per_payment");
    await limit(a, { maxPerDay: 0n });
    expect((await refused(pay(a, 1n))).limit).toBe("per_day");
  });

  it("releases on reject, cancel and failed; spends on succeeded; unknown stays held", async () => {
    const [a, b] = await pair();
    await limit(a, { maxPerDay: 100n });
    await limit(b, { maxPerDay: 100n });
    const rejected = (await pay(a, 20n)).actionId;
    const cancelled = (await pay(a, 20n)).actionId;
    const failed = (await pay(a, 20n)).actionId;
    const paid = (await pay(a, 20n)).actionId;
    const unknown = (await pay(a, 20n)).actionId;
    const ofB = (await pay(b, 20n)).actionId;
    const waiting = (await pay(b, 20n)).actionId;
    expect((await refused(pay(a, 1n))).held).toBe(100n);

    await decide(a, rejected, "reject");
    await withOrg(app, a.org, (tx) =>
      cancelAction(tx, { orgId: a.org, agentId: a.agent }, cancelled, new Date()),
    );
    // Approved and with its token, the amount is still only held.
    await decide(a, failed, "approve");
    expect(await states(failed)).toEqual(["HELD"]);
    await run(a, failed, "failed", false);
    await run(a, paid, "succeeded", true, paidBlock(20n));
    await run(a, unknown, "unknown");
    await run(b, ofB, "succeeded", true, paidBlock(20n));

    expect(await states(rejected)).toEqual(["HELD", "RELEASED"]);
    expect(await states(cancelled)).toEqual(["HELD", "RELEASED"]);
    expect(await states(failed)).toEqual(["HELD", "RELEASED"]);
    expect(await states(paid)).toEqual(["HELD", "SPENT:20"]);
    expect(await states(unknown)).toEqual(["HELD"]);
    // Nothing of A's ended B's holds.
    expect(await states(ofB)).toEqual(["HELD", "SPENT:20"]);
    expect(await states(waiting)).toEqual(["HELD"]);
    // Three amounts came back; the spent one and the unknown one still count.
    const [w] = (await withOrg(app, a.org, (tx) => listWalletLimits(tx, a.org))).data;
    expect(w?.totals).toEqual({
      heldToday: 20n,
      spentToday: 20n,
      heldThisMonth: 20n,
      spentThisMonth: 20n,
    });
    await pay(a, 60n);
    expect((await refused(pay(a, 1n))).held).toBe(80n);
    // No runtime role ends a hold by hand: the function is the trigger's only.
    await expectDbError(
      withOrg(app, a.org, (tx) => tx.execute(sql`select wallet_settle()`)),
      /permission denied|trigger/,
    );
  });

  it("only a user of exactly the org sets a limit; every change is appended", async () => {
    const [a, b] = await pair();
    // An agent key has no user: the agent's id, a key's id and B's user are all refused.
    for (const userId of [a.agent, a.keys[0], b.user])
      await expectDbError(limit(a, { userId }), /not a user of the organization of this session/);
    await expectDbError(limit(a, { org: b.org }), /not a user of the organization of this session/);
    expect(await count("wallet_limits", a.org)).toBe(0);
    expect(await count("wallet_limits", b.org)).toBe(0);

    const mixed = `0x${"AbCdEf".repeat(6)}1234`;
    const set = await limit(a, {
      wallet: mixed,
      asset: USDC.toUpperCase().replace("0X", "0x"),
      maxPerPayment: 2n ** 256n - 1n,
      maxPerDay: 0n,
      allowedRecipients: [SHOP, OTHER.toUpperCase().replace("0X", "0x")],
    });
    expect(set).toMatchObject({
      network: BASE,
      asset: USDC,
      wallet: mixed.toLowerCase(),
      maxPerPayment: 2n ** 256n - 1n,
      maxPerDay: 0n,
      maxPerMonth: null,
      allowedRecipients: [SHOP, OTHER],
      totals: { heldToday: 0n, spentToday: 0n, heldThisMonth: 0n, spentThisMonth: 0n },
    });
    await limit(a, { wallet: mixed, maxPerPayment: 5n });
    await limit(b, { wallet: mixed });
    const events = await queryRows<{ before: unknown; after: unknown; actor_user_id: string }>(
      pgx.admin,
      sql`select before, after, actor_user_id from wallet_limit_events
          where org_id = ${a.org}::uuid order by recorded_at`,
    );
    expect(events.map((e) => e.actor_user_id)).toEqual([a.user, a.user]);
    expect(events[0]?.before).toBeNull();
    expect(events[1]?.before).toEqual(events[0]?.after);
    expect(events[1]?.after).toEqual({
      max_per_payment: 5,
      max_per_day: null,
      max_per_month: null,
      allowed_recipients: null,
      // ADR-009a §2.3 (0081): the event holds the old and the new version.
      version: 2,
    });
    expect(events[0]?.after).toMatchObject({ version: 1 });

    const bad = async (over: Partial<WalletLimitInput>, reason: string) => {
      try {
        await limit(a, over);
      } catch (e) {
        expect(e).toBeInstanceOf(WalletLimitInvalid);
        expect((e as WalletLimitInvalid).reason).toBe(reason);
        return;
      }
      throw new Error(`accepted: ${reason}`);
    };
    await bad({ wallet: "0x12" }, "invalid_wallet_key");
    await bad({ network: "Base" }, "invalid_wallet_key");
    await bad({ maxPerDay: -1n }, "invalid_amount");
    await bad({ maxPerMonth: 2n ** 256n }, "invalid_amount");
    await bad(
      { allowedRecipients: [SHOP, SHOP.toUpperCase().replace("0X", "0x")] },
      "invalid_recipients",
    );
    await bad({ allowedRecipients: ["0xzz"] }, "invalid_recipients");
    await bad(
      {
        allowedRecipients: Array.from(
          { length: 101 },
          (_, i) => `0x${i.toString(16).padStart(40, "0")}`,
        ),
      },
      "invalid_recipients",
    );
    expect(await count("wallet_limit_events", a.org)).toBe(2);
  });

  it("the runtime role reads only its own tenant and writes none of the four tables", async () => {
    const [a, b] = await pair();
    await limit(a, { maxPerDay: 50n });
    await limit(b, { maxPerDay: 60n });
    const pa = (await pay(a, 5n)).actionId;
    await pay(b, 6n);
    for (const [t, other] of [
      [a, b],
      [b, a],
    ] as const) {
      const seen = await withOrg(app, t.org, async (tx) => ({
        limits: await queryRows<{ org_id: string }>(tx, sql`select org_id from wallet_limits`),
        events: await queryRows<{ org_id: string }>(
          tx,
          sql`select org_id from wallet_limit_events`,
        ),
        spend: await queryRows<{ org_id: string }>(tx, sql`select org_id from wallet_spend`),
        spendEvents: await queryRows<{ org_id: string }>(
          tx,
          sql`select org_id from wallet_spend_events`,
        ),
        other: await listWalletLimits(tx, other.org),
      }));
      for (const rows of [seen.limits, seen.events, seen.spend, seen.spendEvents])
        expect(rows.map((r) => r.org_id)).toEqual([t.org]);
      expect(seen.other.data).toEqual([]);
    }
    const inA = (q: ReturnType<typeof sql>) => withOrg(app, a.org, (tx) => tx.execute(q));
    for (const q of [
      sql`insert into wallet_limits (org_id, network, asset, wallet, updated_by_user_id)
          values (${a.org}::uuid, ${BASE}, ${USDC}, ${W2}, ${a.user}::uuid)`,
      sql`update wallet_limits set max_per_day = 1000000`,
      sql`delete from wallet_limits`,
      sql`insert into wallet_limit_events (id, org_id, network, asset, wallet, actor_user_id, after)
          values (gen_random_uuid(), ${a.org}::uuid, ${BASE}, ${USDC}, ${W1}, ${a.user}::uuid, '{}')`,
      sql`update wallet_spend set amount = 1`,
      sql`delete from wallet_spend`,
      sql`insert into wallet_spend_events (id, org_id, action_id, kind)
          values (gen_random_uuid(), ${a.org}::uuid, ${pa}::uuid, 'RELEASED')`,
      sql`delete from wallet_spend_events`,
    ])
      await expectDbError(inA(q), /permission denied/);
    // The hold cannot be taken twice, nor for an action of another tenant or type.
    await expectDbError(
      inA(sql`select wallet_hold(${pa}::uuid)`),
      /wallet_spend_pkey|duplicate key/,
    );
    await expectDbError(
      withOrg(app, b.org, (tx) => tx.execute(sql`select wallet_hold(${pa}::uuid)`)),
      /not a pending x402.payment proposal/,
    );
    // Append-only, and a limit row is never deleted, even by the owner of the tables.
    for (const q of [
      sql`update wallet_spend set amount = 1`,
      sql`delete from wallet_spend`,
      sql`update wallet_spend_events set kind = 'RELEASED'`,
      sql`delete from wallet_spend_events`,
      sql`update wallet_limit_events set after = '{}'`,
      sql`delete from wallet_limit_events`,
      sql`delete from wallet_limits`,
      sql`truncate wallet_limits, wallet_limit_events, wallet_spend, wallet_spend_events`,
    ])
      await expectDbError(pgx.admin.execute(q), /append-only|append only|not allowed|never/i);
    // A second terminal event is refused by the database itself.
    await pgx.admin.execute(
      sql`insert into wallet_spend_events (id, org_id, action_id, kind)
          values (gen_random_uuid(), ${a.org}::uuid, ${pa}::uuid, 'RELEASED')`,
    );
    await expectDbError(
      pgx.admin.execute(
        sql`insert into wallet_spend_events (id, org_id, action_id, kind, counted_amount)
            values (gen_random_uuid(), ${a.org}::uuid, ${pa}::uuid, 'SPENT', 5)`,
      ),
      /wallet_spend_events_end_unique/,
    );
  });
});
