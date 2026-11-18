import {
  type Db,
  agents,
  appendLedgerEntry,
  evidence,
  identifiers,
  observations,
  organizations,
  parties,
  partyTaxIds,
  rawEvents,
  taxDeterminations,
  taxRegistrations,
  transactions,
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
  return first(await db.insert(organizations).values({ name, kind, parentOrgId }).returning()).id;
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
    transactionId: tx.id,
    jurisdictionCode: "DE",
    regime: "reverse_charge",
    rateNum: 0n,
    rateDen: 1n,
    taxNum: 0n,
    taxDen: 1n,
    currency: "EUR",
    explanation: "B2B reverse charge",
    status: "final",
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
