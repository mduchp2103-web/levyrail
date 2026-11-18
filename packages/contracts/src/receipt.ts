import { z } from "zod";

/**
 * Levyrail evidence receipt (audit P1-07). It records that Levyrail captured evidence for a
 * payment; it is **not** a tax invoice and does not prove the tax was right. The public form
 * carries no personal data and no buyer tax id.
 */
export const EVIDENCE_RECEIPT_STATEMENT =
  "Not a tax invoice. Not proof that tax was correctly determined.";

export const EvidenceReceipt = z
  .object({
    document_type: z.literal("levyrail.evidence_receipt"),
    is_tax_invoice: z.literal(false),
    statement: z.literal(EVIDENCE_RECEIPT_STATEMENT),
    receipt_id: z.string().min(1),
    issued_at: z.iso.datetime({ offset: true }),
    quote_id: z.string().nullable(),
    determination_id: z.string().nullable(),
    payment: z.object({ network: z.string(), tx_hash: z.string() }).strict(),
    invoice_status: z.enum(["not_started", "drafted", "submitted", "accepted", "rejected"]),
    hash_alg: z.literal("sha-256/jcs"),
    /** sha256 (hex) of the JCS of Levyrail's full private record. */
    record_hash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type EvidenceReceipt = z.infer<typeof EvidenceReceipt>;
