// REAL POSTGRES, ADR-009 §2.6 and docs/api-spec-v1.md §4.14 (Codex lượt 6, #278 7500267312):
// `POST /v1/actions/{id}/result` passes the `x402` block to the database. Stored as reported
// (addresses lower-case), a mismatch with the approved snapshot listed and alerted, `transaction`
// is the `external_action_id`; a `succeeded` report without the block is refused (0071); the block
// on another type is 400 and writes nothing. Two tenants (A, B) with the same wallet addresses.
import { createRegistry, loadTokenKeys } from "@levyrail/actions-core";
import {
  type WalletLimitInput,
  actions,
  createApiKey,
  decideApproval,
  proposeGenericAction,
  setWalletLimit,
  withOrg,
} from "@levyrail/db";
import { x402PaymentAdapter } from "@levyrail/x402-payment";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const BASE = "eip155:8453";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const WALLET = "0x1111111111111111111111111111111111111111";
const SHOP = "0x2222222222222222222222222222222222222222";
const OTHER = "0x3333333333333333333333333333333333333333";
const HOUR = 3_600_000;
const registry = createRegistry([x402PaymentAdapter]);
const KEYS = loadTokenKeys({
  LEVYRAIL_TOKEN_KEYS: `k1=${Buffer.alloc(32, 9).toString("base64url")}`,
  LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
});

type Agent = DelegatedTenant & { key: string; keyId: string };

describePg("x402 block of a result report (ADR-009 §2.6, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      logger: { error: () => undefined },
      tokenKeys: KEYS,
      registry,
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const limit = (t: DelegatedTenant, over: Partial<WalletLimitInput> = {}) =>
    setWalletLimit(pgx.app, t.org, t.user, {
      network: BASE,
      asset: USDC,
      wallet: WALLET,
      maxPerPayment: 100n,
      maxPerDay: 1000n,
      maxPerMonth: 5000n,
      allowedRecipients: [SHOP],
      ...over,
    });
  const tenant = async (tag: string): Promise<Agent> => {
    const t = await delegatedTenant(pgx, `${tag}${String(++n)}`, 1_000_000n);
    await limit(t);
    const { key, id } = await createApiKey(pgx.admin, t.org, ["actions:write", "actions:read"], {
      pepper: PEPPER,
      agentId: t.agent,
    });
    return { ...t, key, keyId: id };
  };
  const tokenFor = async (t: Agent, action: string) => {
    const r = await call(
      app,
      "POST",
      `/v1/actions/${action}/execution-token`,
      t.key,
      {},
      `tok-${String(++n)}`,
    );
    expect(r.status).toBe(201);
    return ((await r.json()) as { execution_token: string }).execution_token;
  };
  /** An approved 7-unit payment of `t` with its execution token. */
  const paid = async (t: Agent) => {
    const now = new Date();
    const action = await withOrg(pgx.app, t.org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: t.org, agentId: t.agent },
        {
          idempotencyKey: `pay-${String(++n)}`,
          type: "x402.payment",
          payload: {
            wallet: WALLET,
            network: BASE,
            asset: USDC,
            pay_to: SHOP,
            amount: "7",
            resource: "https://api.example.com/v1/report",
          },
          estimate: { amount_micros: "10", currency: "USD" },
          expiresAt: new Date(now.getTime() + HOUR),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: t.keyId,
        },
        now,
      ),
    ).then((p) => p.actionId);
    await withOrg(pgx.app, t.org, async (tx) => {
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
    return { action, token: await tokenFor(t, action) };
  };
  const block = (over: Record<string, string> = {}) => ({
    network: BASE,
    asset: USDC.toUpperCase().replace("0X", "0x"),
    payer: WALLET,
    pay_to: SHOP,
    amount: "7",
    transaction: "0xabc123",
    ...over,
  });
  const report = (t: Agent, action: string, body: Record<string, unknown>, idem: string) =>
    call(app, "POST", `/v1/actions/${action}/result`, t.key, body, idem);
  const succeeded = (token: string, extra: Record<string, unknown> = {}) => ({
    execution_token: token,
    outcome: "succeeded",
    cost: { state: "unknown" },
    ...extra,
  });
  /** What the database holds for `action`: its report, x402 report, alerts, wallet events, token. */
  const stored = async (action: string) => {
    const [r] = await queryRows<{
      reports: string;
      external: string | null;
      x402: string | null;
      alerts: string;
      redeemed: boolean;
      exec: string;
    }>(
      pgx.admin,
      sql`select (select count(*)::text from execution_reports r where r.action_id = a.id) as reports,
                 (select r.external_action_id from execution_reports r where r.action_id = a.id) as external,
                 (select concat_ws('|', x.network, x.asset, x.payer, x.pay_to, x.amount::text,
                                   x.transaction, array_to_string(x.mismatch, ','))
                    from x402_reports x where x.action_id = a.id) as x402,
                 (select count(*)::text from anomaly_alerts al where al.action_id = a.id
                     and al.rule = 'x402_report_mismatch') as alerts,
                 (select t.redeemed_at is not null from execution_tokens t where t.action_id = a.id) as redeemed,
                 a.execution_status as exec
            from actions a where a.id = ${action}::uuid`,
    );
    const wallet = (
      await queryRows<{ kind: string }>(
        pgx.admin,
        sql`select kind from wallet_spend_events where action_id = ${action}::uuid order by recorded_at, kind`,
      )
    ).map((w) => w.kind);
    return { ...r, wallet };
  };

  it("an amount above 2^256 - 1 is 400 and writes nothing; the largest amount is stored as reported (F14-12)", async () => {
    const max = (2n ** 256n - 1n).toString();
    for (const t of [await tenant("RxM"), await tenant("RxN")]) {
      const p = await paid(t);
      for (const [i, amount] of [(2n ** 256n).toString(), "9".repeat(78)].entries()) {
        const r = await report(
          t,
          p.action,
          succeeded(p.token, { x402: block({ amount }) }),
          `big-${String(i)}`,
        );
        expect([amount, r.status]).toEqual([amount, 400]);
        expect(((await r.json()) as { code: string }).code).toBe("validation_failed");
        expect(await stored(p.action)).toMatchObject({ reports: "0", x402: null, redeemed: false });
      }
      const ok = await report(
        t,
        p.action,
        succeeded(p.token, { x402: block({ amount: max }) }),
        "max",
      );
      expect(ok.status).toBe(201);
      expect((await stored(p.action)).x402).toContain(`|${max}|`);
    }
  });

  it("a succeeded report stores its block as reported; the transaction is the external id; a replay writes nothing", async () => {
    const a = await tenant("RxA");
    const b = await tenant("RxB");
    const pa = await paid(a);
    const pb = await paid(b);
    const body = succeeded(pa.token, { x402: block() });
    const r = await report(a, pa.action, body, "rep");
    expect(r.status).toBe(201);
    expect(await stored(pa.action)).toMatchObject({
      reports: "1",
      external: "0xabc123",
      x402: `${BASE}|${USDC}|${WALLET}|${SHOP}|7|0xabc123|`,
      alerts: "0",
      redeemed: true,
      wallet: ["HELD", "SPENT"],
    });
    const again = await report(a, pa.action, body, "rep");
    expect(again.status).toBe(200);
    expect(await stored(pa.action)).toMatchObject({ reports: "1", alerts: "0" });
    // B's payment on the same addresses is untouched by A's report.
    expect(await stored(pb.action)).toMatchObject({
      reports: "0",
      x402: null,
      redeemed: false,
      wallet: ["HELD"],
    });
  });

  it("money sent elsewhere is listed and alerted for its own tenant only", async () => {
    const a = await tenant("RmA");
    const b = await tenant("RmB");
    const pa = await paid(a);
    await paid(b);
    const r = await report(
      a,
      pa.action,
      succeeded(pa.token, { x402: block({ pay_to: OTHER }) }),
      "m",
    );
    expect(r.status).toBe(201);
    expect(await stored(pa.action)).toMatchObject({
      x402: `${BASE}|${USDC}|${WALLET}|${OTHER}|7|0xabc123|pay_to`,
      alerts: "1",
    });
    const [alerts] = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from anomaly_alerts where org_id = ${b.org}::uuid`,
    );
    expect(alerts?.n).toBe("0");
  });

  it("an external_action_id other than the transaction is 400 and writes nothing; the same one is taken", async () => {
    const a = await tenant("ReA");
    const pa = await paid(a);
    const bad = await report(
      a,
      pa.action,
      succeeded(pa.token, { x402: block(), external_action_id: "other-id" }),
      "e1",
    );
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { code?: string }).code).toBe("validation_failed");
    expect(await stored(pa.action)).toMatchObject({
      reports: "0",
      redeemed: false,
      wallet: ["HELD"],
    });
    const ok = await report(
      a,
      pa.action,
      succeeded(pa.token, { x402: block(), external_action_id: "0xabc123" }),
      "e2",
    );
    expect(ok.status).toBe(201);
    expect(await stored(pa.action)).toMatchObject({ reports: "1", external: "0xabc123" });
  });

  it("a succeeded x402 report without the block is 400 and the hold stays HELD; failed needs none", async () => {
    const a = await tenant("RnA");
    const pa = await paid(a);
    const r = await report(a, pa.action, succeeded(pa.token), "n1");
    expect(r.status).toBe(400);
    expect(((await r.json()) as { code?: string }).code).toBe("validation_failed");
    expect(await stored(pa.action)).toMatchObject({
      reports: "0",
      redeemed: false,
      wallet: ["HELD"],
    });
    const failed = await report(
      a,
      pa.action,
      { execution_token: pa.token, outcome: "failed", cost: { state: "unknown" } },
      "n2",
    );
    expect(failed.status).toBe(201);
    expect(await stored(pa.action)).toMatchObject({ reports: "1", x402: null });
  });

  it("the block on another action type is 400 and writes nothing", async () => {
    const a = await tenant("RoA");
    const started = await startDelegated(pgx.app, a, a.keyId, { token: false });
    const token = await tokenFor(a, started.action);
    const r = await report(a, started.action, succeeded(token, { x402: block() }), "o1");
    expect(r.status).toBe(400);
    expect(((await r.json()) as { code?: string }).code).toBe("validation_failed");
    expect(await stored(started.action)).toMatchObject({
      reports: "0",
      redeemed: false,
      x402: null,
    });
    const ok = await report(a, started.action, succeeded(token), "o2");
    expect(ok.status).toBe(201);
  });
});
