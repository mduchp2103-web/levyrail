// REAL POSTGRES, api-spec §4.14 and ADR-009 §2.4: `POST /v1/actions` accepts `type: "x402.payment"`
// with the API's own built-in registry (no registry injected: this is what is served). The proposal
// takes its wallet hold in the transaction that writes it; a refusal of `wallet_hold()` is a 409
// with its code (and, for a limit, `limit` and `held`) and writes nothing. Two tenants with the
// same wallet, asset and recipient addresses: neither sees nor counts the other's holds.
import { loadTokenKeys } from "@levyrail/actions-core";
import {
  type WalletLimitInput,
  actions,
  createApiKey,
  decideApproval,
  setWalletLimit,
  withOrg,
} from "@levyrail/db";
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
const KEYS = loadTokenKeys({
  LEVYRAIL_TOKEN_KEYS: `k1=${Buffer.alloc(32, 9).toString("base64url")}`,
  LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
});

describePg("POST /v1/actions with x402.payment (api-spec §4.14, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    // No `registry`: the route's built-in one is the one under test.
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      logger: { error: () => undefined },
      tokenKeys: KEYS,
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
      maxPerDay: 150n,
      maxPerMonth: 5000n,
      allowedRecipients: [SHOP],
      ...over,
    });
  const tenant = async (tag: string, withLimit = true) => {
    const t = await delegatedTenant(pgx, `${tag}${String(++n)}`, 1_000_000n);
    if (withLimit) await limit(t);
    const { key } = await createApiKey(pgx.admin, t.org, ["actions:write", "actions:read"], {
      pepper: PEPPER,
      agentId: t.agent,
    });
    return { ...t, key };
  };
  const propose = (key: string, over: Record<string, unknown> = {}) =>
    call(
      app,
      "POST",
      "/v1/actions",
      key,
      {
        type: "x402.payment",
        payload: {
          wallet: WALLET,
          network: BASE,
          asset: USDC,
          pay_to: SHOP,
          amount: "70",
          resource: "https://api.example.com/v1/report",
          ...over,
        },
        estimate: { amount_micros: "10", currency: "USD" },
        expires_at: new Date(Date.now() + HOUR).toISOString(),
      },
      `x402-${String(++n)}`,
    );
  const holds = async (org: string) =>
    (
      await queryRows<{ amount: string; kind: string }>(
        pgx.admin,
        sql`select s.amount::text as amount, e.kind from wallet_spend s
              join wallet_spend_events e on e.action_id = s.action_id
             where s.org_id = ${org}::uuid order by s.amount, e.kind`,
      )
    ).map((r) => `${r.amount}:${r.kind}`);
  const actionCount = async (org: string) =>
    (
      await queryRows<{ n: string }>(
        pgx.admin,
        sql`select count(*)::text as n from actions where org_id = ${org}::uuid`,
      )
    )[0]?.n;

  it("is accepted with the built-in registry: 201, and the wallet hold is taken", async () => {
    const a = await tenant("Xa");
    const r = await propose(a.key);
    expect(r.status).toBe(201);
    const body = (await r.json()) as { type: string; execution_mode: string };
    expect(body).toMatchObject({ type: "x402.payment", execution_mode: "delegated" });
    expect(await holds(a.org)).toEqual(["70:HELD"]);
  });

  it("a wallet with no limits is 409 wallet_not_registered, and nothing is written", async () => {
    const a = await tenant("Xn", false);
    const r = await propose(a.key);
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ code: "wallet_not_registered" });
    expect(await actionCount(a.org)).toBe("0");
    expect(await holds(a.org)).toEqual([]);
  });

  it("a recipient off the list is 409 wallet_recipient_not_allowed, nothing written", async () => {
    const a = await tenant("Xr");
    const r = await propose(a.key, { pay_to: OTHER });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ code: "wallet_recipient_not_allowed" });
    expect(await actionCount(a.org)).toBe("0");
  });

  it("over a limit is 409 wallet_limit_exceeded with the limit, and held for a day or month", async () => {
    const a = await tenant("Xl");
    const per = await propose(a.key, { amount: "101" });
    expect(per.status).toBe(409);
    const p1 = (await per.json()) as Record<string, unknown>;
    expect(p1).toMatchObject({ code: "wallet_limit_exceeded", limit: "per_payment" });
    expect(p1).not.toHaveProperty("held");

    expect((await propose(a.key, { amount: "100" })).status).toBe(201);
    const day = await propose(a.key, { amount: "60" });
    expect(day.status).toBe(409);
    expect(await day.json()).toMatchObject({
      code: "wallet_limit_exceeded",
      limit: "per_day",
      held: "100",
    });
    expect(await holds(a.org)).toEqual(["100:HELD"]);
  });

  it("two tenants with the same wallet: each counts only its own holds", async () => {
    const a = await tenant("Xa2");
    const b = await tenant("Xb2");
    expect((await propose(a.key, { amount: "100" })).status).toBe(201);
    // B's day limit is untouched by A's 100: B may hold 100 too.
    expect((await propose(b.key, { amount: "100" })).status).toBe(201);
    const over = await propose(b.key, { amount: "60" });
    expect(await over.json()).toMatchObject({ limit: "per_day", held: "100" });
    expect(await holds(a.org)).toEqual(["100:HELD"]);
    expect(await holds(b.org)).toEqual(["100:HELD"]);
  });

  it("a failed report naming a transaction ends UNKNOWN and keeps the hold HELD; the other tenant is untouched (ADR-009 §2.5)", async () => {
    const a = await tenant("Xf");
    const b = await tenant("Xg");
    const pa = await propose(a.key);
    const pb = await propose(b.key, { amount: "40" });
    expect(pa.status).toBe(201);
    expect(pb.status).toBe(201);
    const action = ((await pa.json()) as { action_id: string }).action_id;
    const other = ((await pb.json()) as { action_id: string }).action_id;
    await withOrg(pgx.app, a.org, async (tx) => {
      const [row] = await tx
        .select({ h: actions.snapshotHash })
        .from(actions)
        .where(sql`${actions.id} = ${action}`);
      return decideApproval(
        tx,
        { orgId: a.org, userId: a.user },
        action,
        { decision: "approve", snapshotHash: row?.h ?? "" },
        new Date(),
      );
    });
    const tok = await call(
      app,
      "POST",
      `/v1/actions/${action}/execution-token`,
      a.key,
      {},
      `tok-${String(++n)}`,
    );
    expect(tok.status).toBe(201);
    const { execution_token } = (await tok.json()) as { execution_token: string };
    const r = await call(
      app,
      "POST",
      `/v1/actions/${action}/result`,
      a.key,
      {
        execution_token,
        outcome: "failed",
        cost: { state: "unknown" },
        x402: {
          network: BASE,
          asset: USDC,
          payer: WALLET,
          pay_to: SHOP,
          amount: "70",
          transaction: `0x${"ab".repeat(32)}`,
        },
      },
      `rep-${String(++n)}`,
    );
    expect(r.status).toBe(201);
    const execution = async (id: string) => {
      const [x] = await queryRows<{ status: string }>(
        pgx.admin,
        sql`select execution_status as status from actions where id = ${id}::uuid`,
      );
      const events = await queryRows<{ e: string }>(
        pgx.admin,
        sql`select to_status || ':' || source || ':' || coalesce(reason, '-') as e from action_events
             where action_id = ${id}::uuid and axis = 'execution' and source <> 'token'
             order by occurred_at, id`,
      );
      return { status: x?.status, events: events.map((e) => e.e) };
    };
    expect(await execution(action)).toEqual({
      status: "UNKNOWN",
      events: ["UNKNOWN:report:failed_with_transaction"],
    });
    expect(await holds(a.org)).toEqual(["70:HELD"]);
    // B's proposal, wallet and hold are untouched by A's report.
    expect(await holds(b.org)).toEqual(["40:HELD"]);
    expect((await execution(other)).events).toEqual([]);
    // A's held 70 still counts in its day (150): 81 more is refused, B may still take 100.
    const over = await propose(a.key, { amount: "81" });
    expect(over.status).toBe(409);
    expect(await over.json()).toMatchObject({ limit: "per_day", held: "70" });
    expect((await propose(b.key, { amount: "100" })).status).toBe(201);
  });
});
