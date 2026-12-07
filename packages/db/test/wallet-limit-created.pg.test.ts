// REAL POSTGRES (ADR-009 §2.4; docs/api-spec-v1.md §4.14) under role levyrail_app: a write of a
// wallet's limits says whether it made the row or replaced it, from the event of that same
// write. Two tenants with the same wallet address.
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, type WalletLimitInput, putWalletLimit } from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

const BASE = "eip155:8453";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const W1 = "0x1111111111111111111111111111111111111111";
const W2 = "0x4444444444444444444444444444444444444444";

describePg("putWalletLimit: created or replaced (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let a: DelegatedTenant;
  let b: DelegatedTenant;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    a = await delegatedTenant(pgx, "WcA", 1_000_000n);
    b = await delegatedTenant(pgx, "WcB", 1_000_000n);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const put = (t: DelegatedTenant, over: Partial<WalletLimitInput> = {}) =>
    putWalletLimit(app, t.org, t.user, {
      network: BASE,
      asset: USDC,
      wallet: W1,
      maxPerPayment: null,
      maxPerDay: 100n,
      maxPerMonth: null,
      allowedRecipients: null,
      ...over,
    });

  it("the first write of a wallet key creates, every later one replaces, per tenant and per key", async () => {
    const first = await put(a);
    expect(first.created).toBe(true);
    expect(first.limit).toMatchObject({ wallet: W1, maxPerDay: 100n });
    const second = await put(a, { maxPerDay: 50n });
    expect(second.created).toBe(false);
    expect(second.limit.maxPerDay).toBe(50n);
    // The same values again are still a replacement.
    expect((await put(a, { maxPerDay: 50n })).created).toBe(false);
    // Another wallet of A, and the same wallet of B, are rows of their own.
    expect((await put(a, { wallet: W2 })).created).toBe(true);
    expect((await put(b)).created).toBe(true);
    expect((await put(b)).created).toBe(false);
    expect((await put(a, { wallet: W2 })).created).toBe(false);
    // An address in upper case is the same key.
    expect((await put(a, { wallet: W1.toUpperCase().replace("0X", "0x") })).created).toBe(false);
  });
});
