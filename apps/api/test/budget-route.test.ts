// LEV-012 A5e (docs/api-spec-v1.md §4.4; ADR-007 §2.7): `GET /v1/budget`. What is left of the org's
// budget, read from the database's own books; it holds nothing. PGlite, all migrations. Tenants A and
// B, an agent and a human each. Amounts are integer strings (hard rule 1), never numbers.
import { loadTokenKeys } from "@levyrail/actions-core";
import { budgets, insertPolicyVersion, withOrg } from "@levyrail/db";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { HOUR, PEPPER, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const KEYS = loadTokenKeys({
  LEVYRAIL_TOKEN_KEYS: `k1=${Buffer.alloc(32, 1).toString("base64url")}`,
  LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
});
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const app = () =>
  createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    logger: { error: () => undefined },
    now: () => T0,
    tokenKeys: KEYS,
  });
const budget = (o: Org, currency: string, limit: bigint) =>
  t.db.insert(budgets).values({ orgId: o.org, currency, limitMicros: limit });
const allowCustom = (o: Org) =>
  withOrg(t.db, o.org, (tx) =>
    insertPolicyVersion(tx, {
      orgId: o.org,
      document: {
        schema: "levyrail.policy.v1",
        default: "REQUIRE_APPROVAL",
        rules: [{ id: "allow-custom", effect: "ALLOW", when: { action_type: ["custom.*"] } }],
      },
      documentHash: "a".repeat(64),
      createdByUserId: o.user,
    }),
  );
const read = async (o: Org, query = "", key?: string) =>
  call(app(), "GET", `/v1/budget${query}`, key ?? (await t.agentKey(o)));
/** The UTC month the database clock is in: the period the answer names. */
const thisMonth = () => {
  const n = new Date();
  const start = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1));
  const end = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1));
  return { start: start.toISOString(), end: end.toISOString() };
};
const iso = (s: unknown) => new Date(String(s)).toISOString();

/** A delegated action of `o` holding `estimate` micro-units; returns what the agent needs next. */
async function propose(o: Org, idem: string, estimate: string) {
  const key = await t.agentKey(o);
  const p = await json(
    await call(
      app(),
      "POST",
      "/v1/actions",
      key,
      {
        type: "custom.send_note",
        payload: { text: idem },
        estimate: { amount_micros: estimate, currency: "USD" },
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      idem,
    ),
  );
  expect(p.action_id).toBeDefined();
  return { key, id: String(p.action_id) };
}

describe("reading the budget", () => {
  it("an untouched budget: the limit is all available; amounts are strings; the period is this UTC month", async () => {
    await budget(t.A, "USD", 1_000_000n);
    const r = await read(t.A);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const b = await json(r);
    expect(b).toMatchObject({
      currency: "USD",
      limit_micros: "1000000",
      spent_micros: "0",
      held_micros: "0",
      available_micros: "1000000",
      blocked: false,
      blocked_reason: null,
    });
    expect(typeof b.budget_id).toBe("string");
    const p = b.period as { start: string; end: string };
    expect({ start: iso(p.start), end: iso(p.end) }).toEqual(thisMonth());
  });

  it("a hold is held, not spent; the reading itself holds nothing; a human key reads it too", async () => {
    await budget(t.A, "USD", 1_000_000n);
    await allowCustom(t.A);
    await propose(t.A, "h1", "250000");
    const first = await json(await read(t.A));
    expect(first).toMatchObject({
      spent_micros: "0",
      held_micros: "250000",
      available_micros: "750000",
    });
    // Reading twice changes nothing: only a propose reserves.
    expect(await json(await read(t.A))).toEqual(first);
    expect(await json(await read(t.A, "", await t.humanKey(t.A)))).toEqual(first);
  });

  it("a reported cost is spent (rounded up) and releases the hold", async () => {
    await budget(t.A, "USD", 1_000_000n);
    await allowCustom(t.A);
    const { key, id } = await propose(t.A, "h1", "250000");
    const tk = await json(
      await call(app(), "POST", `/v1/actions/${id}/execution-token`, key, {}, "tok1"),
    );
    const done = await call(
      app(),
      "POST",
      `/v1/actions/${id}/result`,
      key,
      {
        execution_token: tk.execution_token,
        outcome: "succeeded",
        cost: {
          state: "reported",
          items: [{ provider_id: "p", provider_request_id: "r1", amount_micros: "100000" }],
        },
      },
      "res1",
    );
    expect(done.status).toBe(201);
    const b = await json(await read(t.A));
    expect(b).toMatchObject({
      spent_micros: "100000",
      held_micros: "0",
      available_micros: "900000",
    });
  });

  it("a blocked budget says why", async () => {
    await budget(t.A, "USD", 1_000_000n);
    await t.db
      .update(budgets)
      .set({ blockedAt: new Date(), blockedReason: "overage" })
      .where(and(eq(budgets.orgId, t.A.org), eq(budgets.currency, "USD")));
    const b = await json(await read(t.A));
    expect(b).toMatchObject({ blocked: true, blocked_reason: "overage" });
  });
});

describe("which budget", () => {
  it("two currencies: one must be named; each answers by itself; an unknown one is 404", async () => {
    await budget(t.A, "USD", 1_000_000n);
    await budget(t.A, "EUR", 5_000_000n);
    const none = await read(t.A);
    expect(none.status).toBe(400);
    expect((await json(none)).code).toBe("validation_failed");
    expect((await json(await read(t.A, "?currency=EUR"))).limit_micros).toBe("5000000");
    expect((await json(await read(t.A, "?currency=USD"))).limit_micros).toBe("1000000");
    expect((await read(t.A, "?currency=GBP")).status).toBe(404);
  });

  it("an org with no budget is 404; a malformed or repeated currency is 400", async () => {
    expect((await read(t.A)).status).toBe(404);
    await budget(t.A, "USD", 1n);
    for (const q of ["?currency=usd", "?currency=US", "?currency=", "?currency=USD&currency=EUR"])
      expect((await read(t.A, q)).status).toBe(400);
    expect((await read(t.A, "?currency=USD")).status).toBe(200);
  });
});

describe("two tenants", () => {
  it("each reads only its own books; naming the other's currency is the same 404 as none", async () => {
    await budget(t.A, "USD", 1_000_000n);
    await budget(t.B, "EUR", 7_000_000n);
    await allowCustom(t.A);
    await propose(t.A, "h1", "250000");
    const a = await json(await read(t.A));
    const b = await json(await read(t.B));
    expect(a).toMatchObject({ currency: "USD", held_micros: "250000" });
    expect(b).toMatchObject({ currency: "EUR", limit_micros: "7000000", held_micros: "0" });
    expect(a.budget_id).not.toBe(b.budget_id);
    // B names A's currency: nothing of A's is visible, and the answer is as for a currency nobody has.
    const cross = await read(t.B, "?currency=USD");
    const nobody = await read(t.B, "?currency=GBP");
    expect(cross.status).toBe(404);
    expect(await cross.text()).toBe(await nobody.text());
  });

  it("the key decides: no key is 401; a key without actions:read is 403", async () => {
    await budget(t.A, "USD", 1_000_000n);
    expect(
      (await call(app(), "GET", "/v1/budget", "lr_test_nobody_" + "q".repeat(40))).status,
    ).toBe(401);
    const weak = await t.key(t.A.org, ["receipts:read"], { agentId: t.A.agent });
    expect((await read(t.A, "", weak)).status).toBe(403);
  });
});
