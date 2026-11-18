import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import { type Db, parties, partyTaxIds, taxIdChecks } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { first, freshPglite } from "./pglite.js";

let client: PGlite;
let db: Db;
let partyTaxIdId: string;

const check = (over: Partial<typeof taxIdChecks.$inferInsert> = {}) => ({
  partyTaxIdId,
  checkedAt: new Date("2026-11-17T10:00:00Z"),
  service: "vies",
  result: "valid",
  consultationRef: "WAPIAAAAZ",
  requesterTaxId: "PL1234567890",
  rawResponse: { valid: true },
  ...over,
});

beforeAll(async () => {
  ({ client, db } = await freshPglite());
  const orgId = await createOrg(db, "A");
  const party = first(
    await db.insert(parties).values({ orgId, kind: "business", countryCode: "DE" }).returning(),
  );
  partyTaxIdId = first(
    await db
      .insert(partyTaxIds)
      .values({ partyId: party.id, jurisdictionCode: "DE", taxId: "DE129274202" })
      .returning(),
  ).id;
  await db.insert(taxIdChecks).values(check());
});

describe("tax_id_checks (as owner)", () => {
  it("stores a check", async () => {
    const [row] = await db.select().from(taxIdChecks);
    expect(row).toMatchObject({ service: "vies", result: "valid", consultationRef: "WAPIAAAAZ" });
    expect(row?.rawResponse).toEqual({ valid: true });
    expect(row?.recordedAt).toBeInstanceOf(Date);
  });

  it("rejects UPDATE, DELETE and TRUNCATE", async () => {
    await expect(client.query("update tax_id_checks set result = 'invalid'")).rejects.toThrow(
      /append-only/,
    );
    await expect(client.query("delete from tax_id_checks")).rejects.toThrow(/append-only/);
    await expect(client.query("truncate tax_id_checks")).rejects.toThrow(/append-only/);
  });

  it("only knows the vies service and the three results", async () => {
    await expect(db.insert(taxIdChecks).values(check({ service: "hmrc" }))).rejects.toThrow();
    await expect(db.insert(taxIdChecks).values(check({ result: "maybe" }))).rejects.toThrow();
    for (const result of ["valid", "invalid", "unavailable"]) {
      await db.insert(taxIdChecks).values(check({ result }));
    }
  });

  it("must point at an existing party_tax_ids row", async () => {
    await expect(
      db
        .insert(taxIdChecks)
        .values(check({ partyTaxIdId: "00000000-0000-7000-8000-000000000000" })),
    ).rejects.toThrow();
  });
});
