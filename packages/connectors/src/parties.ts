import { and, asc, eq } from "drizzle-orm";
import { type Db, agents, identifiers, parties, partyTaxIds } from "@levyrail/db";
import type { AgentInput, BuyerInput } from "./types.js";

export interface Resolved {
  readonly id: string;
  readonly warnings: string[];
}

/**
 * Finds the buyer in this org, in order: tax id, then wallet, else creates a party.
 * Every lookup joins `parties` on `org_id`, so another org's buyers are never matched,
 * even where row-level security is not active (owner connections, tests).
 */
export async function resolveBuyer(tx: Db, orgId: string, buyer: BuyerInput): Promise<Resolved> {
  const warnings: string[] = [];
  const byTax =
    buyer.taxId === null
      ? undefined
      : (
          await tx
            .select({ id: parties.id })
            .from(partyTaxIds)
            .innerJoin(parties, eq(parties.id, partyTaxIds.partyId))
            .where(
              and(
                eq(parties.orgId, orgId),
                eq(partyTaxIds.jurisdictionCode, buyer.taxId.jurisdiction),
                eq(partyTaxIds.taxId, buyer.taxId.value),
              ),
            )
            .orderBy(asc(partyTaxIds.recordedAt))
            .limit(1)
        )[0]?.id;
  const byWallet =
    buyer.wallet === null
      ? undefined
      : (
          await tx
            .select({ id: parties.id })
            .from(identifiers)
            .innerJoin(parties, eq(parties.id, identifiers.partyId))
            .where(
              and(
                eq(parties.orgId, orgId),
                eq(identifiers.kind, "wallet"),
                eq(identifiers.namespace, buyer.wallet.namespace),
                eq(identifiers.value, buyer.wallet.address),
              ),
            )
            .limit(1)
        )[0]?.id;

  let id = byTax ?? byWallet;
  if (id === undefined) {
    const [created] = await tx
      .insert(parties)
      .values({
        orgId,
        kind: buyer.kind,
        countryCode: buyer.country,
        displayName: buyer.displayName,
      })
      .returning({ id: parties.id });
    if (created === undefined) throw new Error("party insert returned no row");
    id = created.id;
  }
  if (byTax !== undefined && byWallet !== undefined && byTax !== byWallet) {
    warnings.push("buyer: tax id and wallet belong to different parties; matched by tax id");
  }
  if (buyer.taxId !== null && byTax === undefined) {
    // Checking against VIES or another registry is a later step.
    await tx.insert(partyTaxIds).values({
      partyId: id,
      jurisdictionCode: buyer.taxId.jurisdiction,
      taxId: buyer.taxId.value,
      validationStatus: "unverified",
    });
  }
  if (buyer.wallet !== null && byWallet === undefined) {
    const linked = await tx
      .insert(identifiers)
      .values({
        orgId,
        partyId: id,
        kind: "wallet",
        namespace: buyer.wallet.namespace,
        value: buyer.wallet.address,
      })
      .onConflictDoNothing()
      .returning({ id: identifiers.id });
    // Unique per (org, kind, namespace, value): a race inside this org may have linked it first.
    if (linked.length === 0)
      warnings.push(
        "buyer.wallet: already linked to another party of this organization; not linked",
      );
  }
  return { id, warnings };
}

/** Finds the agent by (owner, source, external_ref), else creates it. */
export async function resolveAgent(
  tx: Db,
  ownerPartyId: string,
  agent: AgentInput,
): Promise<string> {
  const [found] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.ownerPartyId, ownerPartyId),
        eq(agents.source, agent.source),
        eq(agents.externalRef, agent.externalRef),
      ),
    )
    .orderBy(asc(agents.createdAt))
    .limit(1);
  if (found !== undefined) return found.id;
  const [created] = await tx
    .insert(agents)
    .values({ ownerPartyId, source: agent.source, externalRef: agent.externalRef })
    .returning({ id: agents.id });
  if (created === undefined) throw new Error("agent insert returned no row");
  return created.id;
}
