// REAL POSTGRES (ADR-012 §2.1; docs/debut/f7-vat-spec.md §2, §7) under role levyrail_app: the VAT
// facts of a delegated proposal are part of its stored snapshot and of its idempotency
// fingerprint; a proposal without them is stored exactly as before. Two tenants, A and B.
import { actionSnapshot, createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ActionError, type Db, proposeGenericAction, withOrg } from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const registry = createRegistry([httpRequestAdapter]);
const HOUR = 3_600_000;
const payload = {
  method: "POST",
  url: "https://api.example.com/v1/orders",
  summary: "Create order 1234",
  verification: {
    check: "http_check",
    url: "https://shop.example.com/orders/1234",
    expect: { status: 200 },
  },
};
const facts = {
  supply_kind: "electronic_service",
  supplier_country: "PL",
  customer_country: "DE",
  customer_territory: "mainland",
  single_establishment: true,
  customer_kind: "business",
  customer_vat_id: "DE123456789",
  net_amount: "100000000",
  currency: "EUR",
} as const;

describePg("VAT facts in a delegated proposal (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let a: DelegatedTenant;
  let b: DelegatedTenant;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    a = await delegatedTenant(pgx, "VatA", 1_000_000n);
    b = await delegatedTenant(pgx, "VatB", 1_000_000n);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const expiresAt = new Date(Math.floor(Date.now() / 1000) * 1000 + HOUR);
  const propose = (t: DelegatedTenant, key: string, vat?: unknown) =>
    withOrg(app, t.org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: t.org, agentId: t.agent },
        {
          idempotencyKey: key,
          type: "http.request",
          payload,
          estimate: { amount_micros: "10", currency: "USD" },
          expiresAt,
          maxExpiresAt: new Date(Date.now() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: t.keys[0],
          ...(vat === undefined ? {} : { vat: vat as typeof facts }),
        },
        new Date(),
      ),
    );
  const stored = async (action: string) => {
    const [row] = await queryRows<{
      org_id: string;
      content: Record<string, unknown>;
      hash: string;
      action_hash: string;
    }>(
      pgx.admin,
      sql`select s.org_id, s.content, s.hash, a.snapshot_hash as action_hash
          from action_snapshots s join actions a on a.id = s.action_id
          where s.action_id = ${action}::uuid`,
    );
    if (row === undefined) throw new Error("no snapshot");
    return row;
  };
  const count = async () =>
    (await queryRows<{ n: string }>(pgx.admin, sql`select count(*)::text as n from actions`))[0]?.n;
  const refused = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (e) {
      if (e instanceof ActionError) return e.code;
      throw e;
    }
    return "accepted";
  };

  it("with facts: the stored snapshot carries them and its hash is bound to them", async () => {
    const withFacts = await propose(a, "vat-1", facts);
    const without = await propose(a, "vat-2");
    const ofB = await propose(b, "vat-1", { ...facts, customer_country: "FR" });
    const sa = await stored(withFacts.actionId);
    const sn = await stored(without.actionId);
    const sb = await stored(ofB.actionId);
    expect(sa.content.vat).toEqual(facts);
    expect(sb.content.vat).toEqual({ ...facts, customer_country: "FR" });
    expect([sa.org_id, sb.org_id]).toEqual([a.org, b.org]);
    // Without facts the key is absent (not null), and the hash is the one of the same content.
    expect("vat" in sn.content).toBe(false);
    for (const s of [sa, sn, sb]) expect(s.action_hash).toBe(s.hash);
    expect(new Set([sa.hash, sn.hash, sb.hash]).size).toBe(3);
    // The stored hash is the hash of the stored content with the facts in it.
    const again = actionSnapshot({
      action_type: "http.request",
      execution_mode: "delegated",
      org_id: a.org,
      agent_id: a.agent,
      payload_schema: sa.content.payload_schema as string,
      payload: sa.content.payload,
      target: sa.content.target as { host: string; url: string },
      estimate: sa.content.estimate as never,
      expires_at: sa.content.expires_at as string,
      vat: facts,
    });
    expect(again.hash).toBe(sa.hash);
  });

  it("a replay answers the same action; other facts under the same key are a conflict", async () => {
    const first = await propose(a, "vat-replay", facts);
    const again = await propose(a, "vat-replay", facts);
    expect(again).toMatchObject({ actionId: first.actionId, created: false });
    expect(
      await refused(() => propose(a, "vat-replay", { ...facts, customer_country: "FR" })),
    ).toBe("idempotency_conflict");
    expect(await refused(() => propose(a, "vat-replay"))).toBe("idempotency_conflict");
    const plain = await propose(a, "vat-plain");
    expect(await refused(() => propose(a, "vat-plain", facts))).toBe("idempotency_conflict");
    expect((await propose(a, "vat-plain")).actionId).toBe(plain.actionId);
    // The same key of tenant B is B's own action.
    const ofB = await propose(b, "vat-replay", facts);
    expect(ofB.created).toBe(true);
    expect(ofB.actionId).not.toBe(first.actionId);
  });

  it.each([
    ["an unknown field", { ...facts, requester: "PL1234567890" }],
    ["a missing fact", { ...facts, customer_kind: undefined }],
    ["an amount as a number", { ...facts, net_amount: 100 }],
    ["null", null],
  ])("%s is refused and nothing is written", async (name, vat) => {
    const before = await count();
    expect(await refused(() => propose(a, `vat-bad-${name}`, vat))).toBe("invalid_payload");
    expect(await count()).toBe(before);
  });
});
