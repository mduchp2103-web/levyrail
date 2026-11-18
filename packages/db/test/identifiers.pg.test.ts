// REAL POSTGRES group: one wallet paying two sellers (brief 11, PR B).
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, identifiers, parties, withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";
import { first } from "./pglite.js";

const BASE = "eip155:8453";
const WALLET = "0x00000000000000000000000000000000000000aa";

describePg("wallet identifiers are per organization (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const org = { A: "", B: "" };
  const party = { A: "", B: "" };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    org.A = await createOrg(pgx.admin, "A");
    org.B = await createOrg(pgx.admin, "B");
    for (const k of ["A", "B"] as const) {
      party[k] = first(
        await withOrg(app, org[k], (tx) =>
          tx.insert(parties).values({ orgId: org[k], kind: "consumer" }).returning(),
        ),
      ).id;
    }
  });

  afterAll(async () => {
    await pgx.close();
  });

  const link = (k: "A" | "B") =>
    withOrg(app, org[k], (tx) =>
      tx
        .insert(identifiers)
        .values({
          orgId: org[k],
          partyId: party[k],
          kind: "wallet",
          namespace: BASE,
          value: WALLET,
        })
        .returning(),
    );

  it("both sellers link the same wallet, each to its own buyer", async () => {
    expect(first(await link("A")).partyId).toBe(party.A);
    expect(first(await link("B")).partyId).toBe(party.B);
  });

  it("each seller sees only its own record of the wallet", async () => {
    for (const k of ["A", "B"] as const) {
      const rows = await withOrg(app, org[k], (tx) =>
        tx.select().from(identifiers).where(eq(identifiers.value, WALLET)),
      );
      expect(rows.map((r) => [r.orgId, r.partyId])).toEqual([[org[k], party[k]]]);
    }
  });

  it("a seller cannot link the wallet twice", async () => {
    await expectDbError(link("A"), /identifiers_org_id_kind_namespace_value_key/);
  });

  it("org_id must be the party's org", async () => {
    await expectDbError(
      pgx.admin.insert(identifiers).values({
        orgId: org.A,
        partyId: party.B,
        kind: "wallet",
        namespace: BASE,
        value: "0x00000000000000000000000000000000000000bb",
      }),
      /cross-tenant reference/,
    );
  });

  it("a wallet must be a canonical CAIP-10 account", async () => {
    for (const [namespace, value] of [
      ["base", WALLET],
      [BASE, "0x00000000000000000000000000000000000000AA"],
      ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "0OIl"],
    ]) {
      await expectDbError(
        pgx.admin.insert(identifiers).values({
          orgId: org.A,
          partyId: party.A,
          kind: "wallet",
          namespace: namespace ?? "",
          value: value ?? "",
        }),
        /identifiers_wallet_caip10/,
      );
    }
  });
});
