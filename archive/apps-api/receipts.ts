import { EVIDENCE_RECEIPT_STATEMENT, EvidenceReceipt, jcsSha256 } from "@levyrail/contracts";
import { type Db, quoteBindings, taxDeterminations, taxQuotes, transactions } from "@levyrail/db";
import { and, asc, desc, eq } from "drizzle-orm";

/**
 * The public evidence receipt of a quote (`rcpt_<uuid>` ↔ `qt_<uuid>`), once a payment was
 * bound to it. Only these fields leave: ids, the network and transaction hash (already public
 * on-chain), status and a hash of the private record. No buyer, wallet, country or tax id.
 */
export async function loadReceipt(db: Db, receiptId: string): Promise<EvidenceReceipt | null> {
  const m = /^rcpt_([0-9a-f-]{36})$/.exec(receiptId);
  if (m?.[1] === undefined) return null;
  const quoteId = `qt_${m[1]}`;
  const [bound] = await db
    .select({
      quote: taxQuotes,
      transactionId: quoteBindings.transactionId,
      checkedAt: quoteBindings.checkedAt,
      externalRef: transactions.externalRef,
      network: transactions.rail,
    })
    .from(quoteBindings)
    .innerJoin(taxQuotes, eq(taxQuotes.quoteId, quoteBindings.quoteId))
    .innerJoin(transactions, eq(transactions.id, quoteBindings.transactionId))
    .where(and(eq(quoteBindings.quoteId, quoteId), eq(quoteBindings.result, "bound")))
    .orderBy(asc(quoteBindings.checkedAt))
    .limit(1);
  if (bound === undefined) return null;
  // externalRef is `<CAIP-2 network>:<tx hash>`; the hash has no colon.
  const cut = bound.externalRef.lastIndexOf(":");
  const [final] = await db
    .select({ id: taxDeterminations.id })
    .from(taxDeterminations)
    .where(
      and(
        eq(taxDeterminations.quoteId, quoteId),
        eq(taxDeterminations.basis, "final"),
        eq(taxDeterminations.transactionId, bound.transactionId),
      ),
    )
    .orderBy(desc(taxDeterminations.recordedAt))
    .limit(1);
  const record = {
    quote_id: quoteId,
    facts_snapshot_hash: bound.quote.factsSnapshotHash,
    transaction_id: bound.transactionId,
    determination_id: final?.id ?? null,
  };
  return EvidenceReceipt.parse({
    document_type: "levyrail.evidence_receipt",
    is_tax_invoice: false,
    statement: EVIDENCE_RECEIPT_STATEMENT,
    receipt_id: receiptId,
    issued_at: bound.checkedAt.toISOString(),
    quote_id: quoteId,
    determination_id: final?.id ?? null,
    payment: {
      network: bound.externalRef.slice(0, cut),
      tx_hash: bound.externalRef.slice(cut + 1),
    },
    invoice_status: "not_started",
    hash_alg: "sha-256/jcs",
    record_hash: jcsSha256(record),
  });
}
