// REAL POSTGRES, ADR-009 §2.4a (Codex lượt 6, #278 7500236500): `POST /v1/actions/{id}/execution-token`
// for an `x402.payment` action whose wallet limit was lowered after the approval. The database
// refuses the token; the route must also COMMIT the stop to INVALIDATED (reason
// `wallet_limit_changed`) so both holds go back, and answer 409 `action_not_executable`. Two
// tenants (A, B) with the same wallet addresses; B's own approved payment is untouched.
import { loadTokenKeys } from "@levyrail/actions-core";
import { createRegistry } from "@levyrail/actions-core";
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
  LEVYRAIL_TOKEN_KEYS: `k1=${Buffer.alloc(32, 7).toString("base64url")}`,
  LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
});

describePg("execution token after a lowered wallet limit (ADR-009 §2.4a, real Postgres)", () => {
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
  const tenant = async (tag: string) => {
    const t = await delegatedTenant(pgx, `${tag}${String(++n)}`, 1_000_000n);
    await limit(t);
    const { key } = await createApiKey(pgx.admin, t.org, ["actions:write", "actions:read"], {
      pepper: PEPPER,
      agentId: t.agent,
    });
    return { ...t, key };
  };
  /** An approved 7-unit payment of `t`: AUTHORIZED, with its wallet and cost holds. */
  const approved = async (t: DelegatedTenant) => {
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
          apiKeyId: t.keys[0],
        },
        now,
      ),
    ).then((p) => p.actionId);
    const decided = await withOrg(pgx.app, t.org, async (tx) => {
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
    expect(decided).toBe("approved");
    return action;
  };
  const token = (key: string, action: string, idem: string) =>
    call(app, "POST", `/v1/actions/${action}/execution-token`, key, {}, idem);
  /** Authorization, execution, the last event's reason, the wallet hold's events, the cost hold, tokens. */
  const state = async (action: string) => {
    const [a] = await queryRows<{
      auth: string;
      exec: string;
      reason: string | null;
      cost: string;
      tokens: string;
    }>(
      pgx.admin,
      sql`select a.authorization_status as auth, a.execution_status as exec,
                 (select e.reason from action_events e where e.action_id = a.id
                   order by e.recorded_at desc, e.id desc limit 1) as reason,
                 (select cr.status from cost_reservations cr join model_operations o
                    on o.id = cr.operation_id where o.action_id = a.id) as cost,
                 (select count(*)::text from execution_tokens t where t.action_id = a.id) as tokens
            from actions a where a.id = ${action}::uuid`,
    );
    const wallet = (
      await queryRows<{ kind: string }>(
        pgx.admin,
        sql`select kind from wallet_spend_events where action_id = ${action}::uuid order by recorded_at, kind`,
      )
    ).map((r) => r.kind);
    return { ...a, wallet };
  };

  it("a limit lowered below the approved amount: 409, INVALIDATED and both holds back, committed", async () => {
    const a = await tenant("TwA");
    const b = await tenant("TwB");
    const held = await approved(a);
    const ofB = await approved(b);
    await limit(a, { maxPerPayment: 6n });

    const r = await token(a.key, held, "first");
    expect(r.status).toBe(409);
    const problem = (await r.json()) as { code?: string; detail?: string };
    expect(problem).toMatchObject({
      code: "action_not_executable",
      detail: "wallet_limit_changed",
    });
    expect(await state(held)).toEqual({
      auth: "INVALIDATED",
      exec: "NOT_STARTED",
      reason: "wallet_limit_changed",
      cost: "RELEASED",
      tokens: "0",
      wallet: ["HELD", "RELEASED"],
    });

    // Asked again, the action is no longer AUTHORIZED: still 409, nothing more written.
    const again = await token(a.key, held, "second");
    expect(again.status).toBe(409);
    expect(((await again.json()) as { code?: string }).code).toBe("action_not_executable");
    expect((await state(held)).wallet).toEqual(["HELD", "RELEASED"]);

    // B's payment on the same wallet address is untouched and still gets its token.
    const okB = await token(b.key, ofB, "b");
    expect(okB.status).toBe(201);
    expect(await state(ofB)).toMatchObject({
      auth: "AUTHORIZED",
      exec: "DISPATCHING",
      tokens: "1",
      wallet: ["HELD"],
    });
  });

  it("a recipient removed from the list is the same refusal; another tenant's key gets the 404", async () => {
    const a = await tenant("TrA");
    const b = await tenant("TrB");
    const held = await approved(a);
    await limit(a, { allowedRecipients: [OTHER] });
    // B's key cannot reach A's action, and so cannot invalidate it.
    const foreign = await token(b.key, held, "b");
    expect(foreign.status).toBe(404);
    expect(await state(held)).toMatchObject({
      auth: "AUTHORIZED",
      cost: "RESERVED",
      wallet: ["HELD"],
    });
    const r = await token(a.key, held, "a");
    expect(r.status).toBe(409);
    expect(await state(held)).toMatchObject({
      auth: "INVALIDATED",
      reason: "wallet_limit_changed",
      cost: "RELEASED",
      wallet: ["HELD", "RELEASED"],
    });
  });

  it("within the limit the token is issued and a replay after a later change is the same token", async () => {
    const a = await tenant("TkA");
    const held = await approved(a);
    const first = await token(a.key, held, "same");
    expect(first.status).toBe(201);
    const body = (await first.json()) as { execution_token: string };
    await limit(a, { maxPerPayment: 0n });
    const replay = await token(a.key, held, "same");
    expect(replay.status).toBe(200);
    expect(((await replay.json()) as { execution_token: string }).execution_token).toBe(
      body.execution_token,
    );
    expect(await state(held)).toMatchObject({
      auth: "AUTHORIZED",
      exec: "DISPATCHING",
      tokens: "1",
    });
  });
});
