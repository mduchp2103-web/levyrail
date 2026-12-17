import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  type Db,
  agents,
  appendLedgerEntry,
  evidence,
  identifiers,
  observations,
  parties,
  people,
  partyTaxIds,
  rawEvents,
  taxDeterminations,
  taxRegistrations,
  transactions,
  users,
  type MemberRole,
} from "../src/index.js";
import { first, sha } from "./pglite.js";

export const APPEND_ONLY_TABLES = [
  "raw_events",
  "observations",
  "evidence",
  "tax_determinations",
  "ledger_entries",
  // Bitemporal: corrections are new rows.
  "tax_registrations",
  "party_tax_ids",
] as const;

export async function createOrg(
  db: Db,
  name: string,
  kind: "platform" | "seller" = "seller",
  parentOrgId: string | null = null,
): Promise<string> {
  // Only the columns it sets: tests that stop at an older migration (e.g. 0112's upgrade test)
  // run this before later columns of `organizations` exist (0131 `internal`).
  const id = randomUUID();
  await db.execute(
    sql`insert into organizations (id, name, kind, parent_org_id) values (${id}, ${name}, ${kind}, ${parentOrgId})`,
  );
  return id;
}

/**
 * A user of `orgId`, e.g. the person who registers a webhook endpoint (ADR-028 §2.5). By default a
 * signed-in person (its own `people` row) with role `owner`; `person: false` gives a user with no
 * person, like the seeded demo users.
 */
export async function createUser(
  db: Db,
  orgId: string,
  displayName = "Fixture user",
  { role = "owner", person = true }: { role?: MemberRole; person?: boolean } = {},
): Promise<string> {
  const personId = person
    ? first(
        await db
          .insert(people)
          .values({ email: `fixture-${randomUUID()}@example.com` })
          .returning(),
      ).id
    : null;
  return first(await db.insert(users).values({ orgId, displayName, personId, role }).returning())
    .id;
}

/** One row in every tenant-owned table for `orgId`. */
export async function seedOrgGraph(db: Db, orgId: string, tag: string): Promise<void> {
  await db.insert(taxRegistrations).values({
    orgId,
    jurisdictionCode: "PL",
    taxId: `PL-${tag}`,
    scheme: "domestic",
    validFrom: new Date("2025-01-01T00:00:00Z"),
  });
  const party = first(
    await db.insert(parties).values({ orgId, kind: "business", countryCode: "DE" }).returning(),
  );
  await db.insert(partyTaxIds).values({ partyId: party.id, jurisdictionCode: "DE", taxId: tag });
  await db.insert(identifiers).values({
    orgId,
    partyId: party.id,
    kind: "wallet",
    namespace: "eip155:8453",
    value: `0x${Buffer.from(tag).toString("hex").padStart(40, "0")}`,
  });
  const agent = first(
    await db.insert(agents).values({ ownerPartyId: party.id, source: "ap2" }).returning(),
  );
  const raw = first(
    await db
      .insert(rawEvents)
      .values({ orgId, rail: "x402", sourceRef: tag, payload: { tag }, payloadHash: sha("a") })
      .returning(),
  );
  const tx = first(
    await db
      .insert(transactions)
      .values({
        orgId,
        rail: "x402",
        externalRef: tag,
        occurredAt: new Date("2026-11-17T10:00:00Z"),
        amountMinor: 20_000n,
        assetId: "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
        assetRegistryVersion: "2026-11-18.1",
        assetDecimals: 6,
        kind: "sale",
        buyerPartyId: party.id,
        agentId: agent.id,
      })
      .returning(),
  );
  await db.insert(observations).values({
    transactionId: tx.id,
    rawEventId: raw.id,
    source: "middleware",
    observedAt: new Date(),
  });
  await db.insert(evidence).values({
    transactionId: tx.id,
    kind: "ip_country",
    value: "DE",
    source: "test",
    capturedAt: new Date(),
  });
  await db.insert(taxDeterminations).values({
    orgId,
    basis: "final",
    transactionId: tx.id,
    status: "calculated",
    liabilityRole: "reverse_charge_buyer",
    jurisdiction: "DE",
    taxType: "vat",
    mechanism: "reverse_charge",
    en16931Category: "AE",
    exemptionReasonCode: "VATEX-EU-AE",
    rateNum: 0n,
    rateDen: 1n,
    taxableNum: 1n,
    taxableDen: 50n,
    taxableCurrency: "EUR",
    taxNum: 0n,
    taxDen: 1n,
    taxCurrency: "EUR",
    taxInTaxCurrencyNum: 0n,
    taxInTaxCurrencyDen: 1n,
    explanationCodes: ["B2B_REVERSE_CHARGE"],
    engineVersion: "test",
    computedAt: new Date("2026-11-17T10:00:00Z"),
  });
  await appendLedgerEntry(db, {
    orgId,
    transactionId: tx.id,
    entryKind: "sale",
    account: "revenue",
    amount: { num: 2n, den: 100n },
    currency: "USDC",
  });
}
