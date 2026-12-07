// REAL POSTGRES: migration 0061 (ADR-009 §2.4a; docs/debut/f6-x402-wallet-limit-spec.md §7 item
// 10, and the paths of item 5 that 0060's test left out) under role levyrail_app. Every case
// makes its own two tenants (A, B) with the same wallet addresses.
import { createRegistry } from "@levyrail/actions-core";
import { x402PaymentAdapter } from "@levyrail/x402-payment";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  ExecutionTokenError,
  type WalletLimitInput,
  actions,
  decideApproval,
  issueExecutionToken,
  issueExecutionTokenChecked,
  proposeGenericAction,
  recheckWallet,
  setWalletLimit,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant, startDelegated } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const BASE = "eip155:8453";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const W1 = "0x1111111111111111111111111111111111111111";
const W2 = "0x4444444444444444444444444444444444444444";
const SHOP = "0x2222222222222222222222222222222222222222";
const OTHER = "0x3333333333333333333333333333333333333333";
const registry = createRegistry([x402PaymentAdapter]);
const HOUR = 3_600_000;
const OPEN = {
  maxPerPayment: 100n,
  maxPerDay: 1000n,
  maxPerMonth: 5000n,
  allowedRecipients: [SHOP],
};

describePg("x402 wallet limits are checked again at approval and at the token (0061)", () => {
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
    const made = [
      await delegatedTenant(pgx, `WrA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `WrB${k}`, 1_000_000n),
    ] as [DelegatedTenant, DelegatedTenant];
    for (const t of made) for (const wallet of [W1, W2]) await limit(t, { wallet });
    return made;
  };
  const limit = (t: DelegatedTenant, over: Partial<WalletLimitInput> = {}) =>
    setWalletLimit(app, t.org, t.user, {
      network: BASE,
      asset: USDC,
      wallet: W1,
      ...OPEN,
      ...over,
    });
  const pay = (t: DelegatedTenant, amount: bigint, wallet = W1, expiresInMs = HOUR) => {
    const now = new Date();
    return withOrg(app, t.org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: t.org, agentId: t.agent },
        {
          idempotencyKey: `pay-${String(++n)}`,
          type: "x402.payment",
          payload: {
            wallet,
            network: BASE,
            asset: USDC,
            pay_to: SHOP,
            amount: amount.toString(),
            resource: "https://api.example.com/v1/report",
          },
          estimate: { amount_micros: "10", currency: "USD" },
          expiresAt: new Date(now.getTime() + expiresInMs),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: t.keys[0],
        },
        now,
      ),
    ).then((p) => p.actionId);
  };
  const approve = (t: DelegatedTenant, action: string) =>
    withOrg(app, t.org, async (tx) => {
      const [a] = await tx
        .select({ h: actions.snapshotHash })
        .from(actions)
        .where(sql`${actions.id} = ${action}`);
      return decideApproval(
        tx,
        { orgId: t.org, userId: t.user },
        action,
        { decision: "approve", snapshotHash: a?.h ?? "" },
        new Date(),
      );
    });
  const tokenInput = (t: DelegatedTenant, action: string) => ({
    actionId: action,
    tokenId: crypto.randomUUID(),
    apiKeyId: t.keys[0],
    kid: "k1",
    tokenHash: hex(`token:${action}:${String(++n)}`),
    expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
    idempotencyKey: `issue:${action}`,
  });
  const token = (t: DelegatedTenant, action: string) =>
    issueExecutionTokenChecked(app, t.org, tokenInput(t, action), new Date());
  /** Authorization, execution, the wallet hold's events, the cost hold, the last event's reason. */
  const state = async (action: string) => {
    const [a] = await queryRows<{ auth: string; exec: string; reason: string | null }>(
      pgx.admin,
      sql`select a.authorization_status as auth, a.execution_status as exec,
                 (select e.reason from action_events e where e.action_id = a.id
                   order by e.recorded_at desc, e.id desc limit 1) as reason
            from actions a where a.id = ${action}::uuid`,
    );
    const wallet = (
      await queryRows<{ kind: string }>(
        pgx.admin,
        sql`select kind from wallet_spend_events where action_id = ${action}::uuid order by recorded_at, kind`,
      )
    ).map((r) => r.kind);
    const [cost] = await queryRows<{ status: string }>(
      pgx.admin,
      sql`select cr.status from cost_reservations cr join model_operations o on o.id = cr.operation_id
          where o.action_id = ${action}::uuid`,
    );
    return { auth: a?.auth, exec: a?.exec, reason: a?.reason, wallet, cost: cost?.status };
  };
  const tokens = async (action: string) =>
    (
      await queryRows<{ n: string }>(
        pgx.admin,
        sql`select count(*)::text as n from execution_tokens where action_id = ${action}::uuid`,
      )
    )[0]?.n;
  const INVALIDATED = {
    auth: "INVALIDATED",
    exec: "NOT_STARTED",
    reason: "wallet_limit_changed",
    wallet: ["HELD", "RELEASED"],
    cost: "RELEASED",
  };
  const CHANGES: [string, Partial<WalletLimitInput>][] = [
    ["every limit is zero", { maxPerPayment: 0n, maxPerDay: 0n, maxPerMonth: 0n }],
    ["only the day's limit is zero", { maxPerDay: 0n }],
    ["only the month's limit is zero", { maxPerMonth: 0n }],
    ["the recipient left the list", { allowedRecipients: [OTHER] }],
    ["the list is empty", { allowedRecipients: [] }],
    ["the per-payment limit is below the amount", { maxPerPayment: 49n }],
  ];

  it.each(CHANGES)(
    "an approval after the limit changed is recorded and invalidated: %s",
    async (_n, change) => {
      const [a, b] = await pair();
      const held = await pay(a, 50n);
      const other = await pay(a, 50n, W2);
      const ofB = await pay(b, 50n);
      await limit(a, change);
      expect(await approve(a, held)).toBe("approved");
      expect(await state(held)).toEqual(INVALIDATED);
      expect(await withOrg(app, a.org, (tx) => recheckWallet(tx, held))).toBe(
        "wallet_hold_missing",
      );
      await expect(token(a, held)).rejects.toMatchObject({ code: "action_not_executable" });
      expect(await tokens(held)).toBe("0");
      // The other wallet of A and the same wallet of B are untouched by A's change.
      for (const [t, action] of [
        [a, other],
        [b, ofB],
      ] as const) {
        await approve(t, action);
        expect(await token(t, action)).toMatchObject({ actionId: action, replayed: false });
        expect(await state(action)).toMatchObject({
          auth: "AUTHORIZED",
          exec: "DISPATCHING",
          wallet: ["HELD"],
        });
      }
    },
  );

  it.each(CHANGES)(
    "a token after the limit changed is refused and the action invalidated: %s",
    async (_n, change) => {
      const [a, b] = await pair();
      const held = await pay(a, 50n);
      const ofB = await pay(b, 50n);
      await approve(a, held);
      await approve(b, ofB);
      await limit(a, change);
      // The plain issue is refused by the database and writes nothing at all.
      const plain = withOrg(app, a.org, (tx) => issueExecutionToken(tx, tokenInput(a, held)));
      await expect(plain).rejects.toBeInstanceOf(ExecutionTokenError);
      await expect(plain).rejects.toMatchObject({
        code: "action_not_executable",
        detail: "wallet_limit_changed",
      });
      expect(await state(held)).toMatchObject({
        auth: "AUTHORIZED",
        wallet: ["HELD"],
        cost: "RESERVED",
      });
      // The checked issue commits the invalidation.
      expect(await token(a, held)).toEqual({ refused: "wallet_limit_changed" });
      expect(await state(held)).toEqual(INVALIDATED);
      expect(await tokens(held)).toBe("0");
      // Again: the action is no longer AUTHORIZED, an ordinary refusal.
      await expect(token(a, held)).rejects.toMatchObject({ code: "action_not_executable" });
      expect(await token(b, ofB)).toMatchObject({ actionId: ofB });
    },
  );

  it("a limit lowered only for the day or the month does not invalidate a held action", async () => {
    const [a] = await pair();
    const first = await pay(a, 50n);
    const second = await pay(a, 50n);
    await limit(a, { maxPerDay: 1n, maxPerMonth: 1n, maxPerPayment: 50n, allowedRecipients: null });
    expect(await withOrg(app, a.org, (tx) => recheckWallet(tx, first))).toBeNull();
    await approve(a, first);
    await approve(a, second);
    expect(await token(a, first)).toMatchObject({ actionId: first, replayed: false });
    // A replay of the same request returns the same token and re-checks nothing.
    const input = tokenInput(a, second);
    const issued = await issueExecutionTokenChecked(app, a.org, input, new Date());
    await limit(a, { maxPerPayment: 0n });
    expect(await issueExecutionTokenChecked(app, a.org, input, new Date())).toMatchObject({
      tokenId: (issued as { tokenId: string }).tokenId,
      replayed: true,
    });
    expect(await state(second)).toMatchObject({
      auth: "AUTHORIZED",
      exec: "DISPATCHING",
      wallet: ["HELD"],
    });
  });

  it("only the action's own tenant and agent reach the re-check; other types pass through", async () => {
    const [a, b] = await pair();
    const held = await pay(a, 50n);
    await approve(a, held);
    await limit(a, { maxPerPayment: 0n });
    // B cannot re-check, issue for, or thereby invalidate A's action.
    await expectDbError(
      withOrg(app, b.org, (tx) => recheckWallet(tx, held)),
      /no such action in this session's organization/,
    );
    await expect(
      issueExecutionTokenChecked(
        app,
        b.org,
        { ...tokenInput(a, held), apiKeyId: b.keys[0] },
        new Date(),
      ),
    ).rejects.toMatchObject({ code: "action_not_found" });
    await expect(
      issueExecutionTokenChecked(
        app,
        a.org,
        { ...tokenInput(a, held), apiKeyId: b.keys[0] },
        new Date(),
      ),
    ).rejects.toMatchObject({ code: "action_not_found" });
    expect(await state(held)).toMatchObject({
      auth: "AUTHORIZED",
      wallet: ["HELD"],
      cost: "RESERVED",
    });
    // An action of another type has no wallet: the re-check is null and its token is issued.
    const http = await startDelegated(app, a, a.keys[0], { token: false });
    expect(await withOrg(app, a.org, (tx) => recheckWallet(tx, http.action))).toBeNull();
    expect(await token(a, http.action)).toMatchObject({ actionId: http.action });
    // An x402.payment written without its hold (never by the product) gets no token.
    const bare = await startDelegated(app, a, a.keys[0], { token: false });
    await pgx.admin.execute(sql`alter table actions disable trigger user`);
    await pgx.admin.execute(
      sql`update actions set type = 'x402.payment' where id = ${bare.action}::uuid`,
    );
    await pgx.admin.execute(sql`alter table actions enable trigger user`);
    await expect(
      withOrg(app, a.org, (tx) => issueExecutionToken(tx, tokenInput(a, bare.action))),
    ).rejects.toMatchObject({ code: "action_not_executable", detail: "wallet_hold_missing" });
    expect(await tokens(bare.action)).toBe("0");
  });

  it("an offer that expires gives the wallet hold back", async () => {
    const [a, b] = await pair();
    const short = await pay(a, 50n, W1, 1500);
    const ofB = await pay(b, 50n);
    await new Promise((r) => setTimeout(r, 1700));
    await withOrg(app, a.org, (tx) => tx.execute(sql`select expire_action(${short}::uuid)`));
    expect(await state(short)).toMatchObject({
      auth: "EXPIRED",
      wallet: ["HELD", "RELEASED"],
      cost: "RELEASED",
    });
    expect(await state(ofB)).toMatchObject({ auth: "PENDING", wallet: ["HELD"] });
  });
});
