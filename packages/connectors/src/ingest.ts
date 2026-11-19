import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  type Db,
  type Kek,
  evidence,
  inboxProcessed,
  numericToBigint,
  observations,
  rawEvents,
  recordInbox,
  recordInboxProcessing,
  recordSettlement,
  storePii,
  transactions,
  withOrg,
} from "@levyrail/db";
import { amountToRational, toDecimalString } from "@levyrail/money";
import { payloadHash } from "./canonical.js";
import { REFUND_OF_KEY } from "./keys.js";
import { resolveAgent, resolveBuyer } from "./parties.js";
import {
  type ConflictField,
  type Connector,
  type IngestResult,
  type NormalizedTransaction,
  type RawInput,
  isInvalid,
} from "./types.js";

type TxRow = typeof transactions.$inferSelect;

/** Thrown inside the event's transaction to roll it back and report `result`. */
class Rollback extends Error {
  constructor(readonly result: IngestResult) {
    super(result.reasons.join("; "));
  }
}

export interface IngestOptions {
  /** With a KEK, the raw payload is also kept encrypted in the vault (inbox_events.payload_pii_id). */
  readonly kek?: Kek;
}

/**
 * Stores a batch through `connector`. Each event runs in its own `withOrg` transaction,
 * so one bad event never affects the others. Results come back in input order.
 * Throws only for a batch-level problem (`BatchError` from `connector.parse`).
 */
export async function ingest<Input>(
  db: Db,
  orgId: string,
  connector: Connector<Input>,
  input: Input,
  options: IngestOptions = {},
): Promise<IngestResult[]> {
  const results: IngestResult[] = [];
  for (const raw of connector.parse(input))
    results.push(await ingestOne(db, orgId, connector, raw, options));
  return results;
}

async function ingestOne<Input>(
  db: Db,
  orgId: string,
  connector: Connector<Input>,
  raw: RawInput,
  options: IngestOptions,
): Promise<IngestResult> {
  const base = { index: raw.index, ...(raw.line === undefined ? {} : { line: raw.line }) };
  const n = connector.normalize(raw);
  if (isInvalid(n)) {
    // Best effort, so the customer can find the row: the payload's own external_ref.
    const ref = (raw.payload as { external_ref?: unknown } | null)?.external_ref;
    const shown = typeof ref === "string" && ref !== "" ? { externalRef: ref } : {};
    return { ...base, ...shown, status: "invalid", reasons: n.reasons, warnings: [] };
  }
  const at = { ...base, externalRef: n.externalRef };
  const result = await processOnce(db, orgId, connector, raw, n, at, options);
  return result;
}

/**
 * The inbox row is written (and committed) before the event is processed. An event whose inbox
 * row was already processed to a result other than `invalid` is a `duplicate` and is not
 * processed a second time; an `invalid` one (for example a refund that arrived before its sale)
 * may be sent again and is processed again. Every attempt appends an inbox_processing row.
 */
async function processOnce<Input>(
  db: Db,
  orgId: string,
  connector: Connector<Input>,
  raw: RawInput,
  n: NormalizedTransaction,
  at: At,
  options: IngestOptions,
): Promise<IngestResult> {
  const hash = payloadHash(raw.payload);
  let inboxId: string;
  try {
    const inbox = await withOrg(db, orgId, async (tx) => {
      const rec = await recordInbox(tx, orgId, {
        source: connector.rail,
        // The same payload under the same source ref is the same event.
        eventId: `${n.sourceRef}#${hash}`,
        type: `ingest.${connector.rail}`,
        payloadHash: hash,
        ...(options.kek === undefined
          ? {}
          : {
              storePayload: () =>
                storePii(
                  tx,
                  options.kek as Kek,
                  orgId,
                  `tenant:${orgId}`,
                  "inbox_payload",
                  JSON.stringify(raw.payload),
                ),
            }),
      });
      return {
        ...rec,
        processed: rec.status === "duplicate" && (await inboxProcessed(tx, orgId, rec.id)),
      };
    });
    if (inbox.processed) return { ...at, status: "duplicate", reasons: [], warnings: [] };
    inboxId = inbox.id;
  } catch (e) {
    return { ...at, status: "invalid", reasons: [`not stored: ${describe(e)}`], warnings: [] };
  }
  let result: IngestResult;
  try {
    result = await withOrg(db, orgId, (tx) => store(tx, orgId, connector, raw, n, at));
  } catch (e) {
    result =
      e instanceof Rollback
        ? e.result
        : { ...at, status: "invalid", reasons: [`not stored: ${describe(e)}`], warnings: [] };
  }
  try {
    await withOrg(db, orgId, (tx) =>
      recordInboxProcessing(
        tx,
        orgId,
        inboxId,
        result.status,
        result.status === "invalid" ? result.reasons.join("; ").slice(0, 500) : null,
      ),
    );
  } catch {
    // The event is stored; failing to log the attempt must not change its outcome.
  }
  return result;
}

const describe = (e: unknown): string => {
  const messages: string[] = [];
  for (let x: unknown = e; x instanceof Error; x = x.cause) messages.push(x.message);
  return messages.join(" <- ");
};

type At = Pick<IngestResult, "index" | "line" | "externalRef">;

async function store<Input>(
  tx: Db,
  orgId: string,
  connector: Connector<Input>,
  raw: RawInput,
  n: NormalizedTransaction,
  at: At,
): Promise<IngestResult> {
  const now = new Date();
  const invalid = (reason: string) =>
    new Rollback({ ...at, status: "invalid", reasons: [reason], warnings: [] });

  // 1-2. Raw event; the unique key (rail, source_ref, payload_hash) is global, so the
  // source ref is scoped to the org: two orgs may both send "order-123".
  const [rawRow] = await tx
    .insert(rawEvents)
    .values({
      orgId,
      rail: connector.rail,
      sourceRef: `${orgId}:${n.sourceRef}`,
      payload: raw.payload,
      payloadHash: payloadHash(raw.payload),
      receivedAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: rawEvents.id });
  if (rawRow === undefined) return { ...at, status: "duplicate", reasons: [], warnings: [] };

  const keys: Record<string, string> = { ...connector.correlationKeys(raw) };
  if (n.refundOf !== null) keys[REFUND_OF_KEY] = n.refundOf;

  // 3. Existing transaction?
  let txRow = await findTransaction(tx, orgId, connector, n.externalRef);
  const warnings: string[] = [...(n.warnings ?? [])];
  let status: "created" | "observed" = "observed";
  if (txRow !== undefined) {
    const conflicts = diff(txRow, await refundOfOf(tx, txRow.id), n);
    if (conflicts.length > 0) {
      // The raw event stays as a record of what was received; the transaction is untouched.
      return {
        ...at,
        status: "conflict",
        transactionId: txRow.id,
        reasons: conflicts.map((c) => `${c.field}: stored ${c.existing}, received ${c.received}`),
        conflicts,
        warnings,
      };
    }
  } else {
    if (n.refundOf !== null) await checkRefund(tx, orgId, connector, n, invalid);
    // 5. Buyer and agent.
    let buyerPartyId: string | null = null;
    let agentId: string | null = null;
    if (n.buyer !== null) {
      const buyer = await resolveBuyer(tx, orgId, n.buyer);
      buyerPartyId = buyer.id;
      warnings.push(...buyer.warnings);
      if (n.agent !== null) agentId = await resolveAgent(tx, buyer.id, n.agent);
    }
    [txRow] = await tx
      .insert(transactions)
      .values({
        orgId,
        rail: connector.rail,
        externalRef: n.externalRef,
        occurredAt: n.occurredAt,
        amountMinor: n.amount.minor,
        assetId: n.amount.asset.id,
        assetRegistryVersion: n.assetRegistryVersion,
        assetDecimals: n.amount.asset.decimals,
        kind: n.kind,
        supplyType: n.supplyType,
        buyerPartyId,
        agentId,
      })
      .returning();
    if (txRow === undefined) throw new Error("transaction insert returned no row");
    status = "created";
    if (connector.rail === "x402") await recordX402Settlement(tx, orgId, txRow, keys);
  }

  // 4. Observation and evidence (evidence already on file is not repeated).
  await tx.insert(observations).values({
    transactionId: txRow.id,
    rawEventId: rawRow.id,
    source: connector.observationSource,
    correlationKeys: keys,
    observedAt: now,
  });
  const known = await tx
    .select({ kind: evidence.kind, value: evidence.value, source: evidence.source })
    .from(evidence)
    .where(eq(evidence.transactionId, txRow.id));
  const seen = new Set(known.map((e) => `${e.kind}\u0000${e.value}\u0000${e.source}`));
  const fresh = connector.evidence(raw).filter((e) => {
    const k = `${e.kind}\u0000${e.value}\u0000${e.source}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (fresh.length > 0) {
    await tx
      .insert(evidence)
      .values(fresh.map((e) => ({ ...e, transactionId: txRow.id, capturedAt: now })));
  }
  return { ...at, status, transactionId: txRow.id, reasons: [], warnings };
}

/**
 * An x402 payment is reported settled by the facilitator: one `settlements` row, finality
 * `reported`, fee 0 (the facilitator charges the seller nothing on-chain). Idempotent.
 */
async function recordX402Settlement(
  tx: Db,
  orgId: string,
  row: TxRow,
  keys: Readonly<Record<string, string>>,
): Promise<void> {
  const ref = keys.tx_hash;
  if (ref === undefined) throw new Error("x402 payment without a tx_hash correlation key");
  await recordSettlement(tx, {
    orgId,
    transactionId: row.id,
    rail: "x402",
    network: keys.network ?? null,
    settlementRef: ref,
    kind: "confirmed",
    grossMinor: row.amountMinor,
    feeMinor: 0n,
    netMinor: row.amountMinor,
    assetId: row.assetId,
    assetDecimals: row.assetDecimals,
    settledAt: row.occurredAt,
    finality: "reported",
    source: "facilitator",
  });
}

async function findTransaction<Input>(
  tx: Db,
  orgId: string,
  connector: Connector<Input>,
  externalRef: string,
  lock = false,
): Promise<TxRow | undefined> {
  const q = tx
    .select()
    .from(transactions)
    .where(
      and(
        eq(transactions.orgId, orgId),
        eq(transactions.rail, connector.rail),
        eq(transactions.externalRef, externalRef),
      ),
    );
  return (await (lock ? q.for("update") : q))[0];
}

/** The sale a stored refund points to, from its first observation. */
async function refundOfOf(tx: Db, transactionId: string): Promise<string | null> {
  const [first] = await tx
    .select({ ref: sql<string | null>`${observations.correlationKeys} ->> ${REFUND_OF_KEY}` })
    .from(observations)
    .where(eq(observations.transactionId, transactionId))
    .orderBy(asc(observations.observedAt), asc(observations.id))
    .limit(1);
  return first?.ref ?? null;
}

const show = (minor: bigint, decimals: number) =>
  toDecimalString(amountToRational({ minor, asset: { id: "", decimals } }), decimals);

/** Fields that define the transaction. Buyer, evidence and supply type may differ per source. */
function diff(row: TxRow, rowRefundOf: string | null, n: NormalizedTransaction): ConflictField[] {
  const out: ConflictField[] = [];
  const cmp = (field: string, existing: string, received: string) => {
    if (existing !== received) out.push({ field, existing, received });
  };
  cmp(
    "asset",
    `${row.assetId}/${row.assetDecimals}`,
    `${n.amount.asset.id}/${n.amount.asset.decimals}`,
  );
  cmp(
    "amount",
    show(row.amountMinor, row.assetDecimals),
    show(n.amount.minor, n.amount.asset.decimals),
  );
  cmp("occurred_at", row.occurredAt.toISOString(), n.occurredAt.toISOString());
  cmp("kind", row.kind, n.kind);
  cmp("refund_of", rowRefundOf ?? "null", n.refundOf ?? "null");
  return out;
}

/**
 * A refund or chargeback must reverse a stored sale of this org (same rail and asset),
 * and all reversals together may not exceed the sale. The sale row is locked so two
 * concurrent refunds cannot both pass the check.
 */
async function checkRefund<Input>(
  tx: Db,
  orgId: string,
  connector: Connector<Input>,
  n: NormalizedTransaction,
  invalid: (reason: string) => Rollback,
): Promise<void> {
  const ref = n.refundOf ?? "";
  const sale = await findTransaction(tx, orgId, connector, ref, true);
  if (sale?.kind !== "sale") throw invalid(`refund_of: no sale "${ref}" in this organization`);
  if (sale.assetId !== n.amount.asset.id || sale.assetDecimals !== n.amount.asset.decimals) {
    throw invalid(`asset: must match the sale (${sale.assetId})`);
  }
  const [row] = await tx
    .select({ total: sql<string>`coalesce(sum(${transactions.amountMinor}), 0)::text` })
    .from(transactions)
    .where(
      and(
        eq(transactions.orgId, orgId),
        eq(transactions.rail, connector.rail),
        inArray(transactions.kind, ["refund", "chargeback"]),
        sql`exists (select 1 from ${observations} o where o.transaction_id = ${transactions.id}
                    and o.correlation_keys ->> ${REFUND_OF_KEY} = ${ref})`,
      ),
    );
  const before = numericToBigint(row?.total ?? "0");
  if (before + n.amount.minor > sale.amountMinor) {
    const d = sale.assetDecimals;
    throw invalid(
      `amount: refunds would total ${show(before + n.amount.minor, d)}, more than the sale's ` +
        `${show(sale.amountMinor, d)} (already refunded ${show(before, d)})`,
    );
  }
}
