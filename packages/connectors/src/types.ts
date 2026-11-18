import type { Db, evidenceKind, observationSource, rail, transactionKind } from "@levyrail/db";
import type { Amount } from "@levyrail/money";

export type Rail = (typeof rail.enumValues)[number];
export type EvidenceKind = (typeof evidenceKind.enumValues)[number];
export type ObservationSource = (typeof observationSource.enumValues)[number];
export type TransactionKind = (typeof transactionKind.enumValues)[number];

/** One source event, before validation. `line` is the CSV line number (header = line 1). */
export interface RawInput {
  readonly payload: unknown;
  readonly index: number;
  readonly line?: number;
}

export interface EvidenceInput {
  readonly kind: EvidenceKind;
  readonly value: string;
  readonly source: string;
}

export interface BuyerInput {
  readonly kind: "business" | "consumer" | "unknown";
  readonly displayName: string | null;
  readonly country: string | null;
  readonly taxId: { readonly jurisdiction: string; readonly value: string } | null;
  /** A CAIP-10 account: namespace = CAIP-2 chain id, address in canonical form. */
  readonly wallet: { readonly namespace: string; readonly address: string } | null;
}

export interface AgentInput {
  readonly externalRef: string;
  readonly source: "ap2" | "visa_tap" | "mastercard_agent_pay" | "mpp" | "other";
}

/** A transaction in Levyrail's own terms. Money is exact: `amount.minor` is a bigint. */
export interface NormalizedTransaction {
  /** Identifies the source event; ingest scopes it to the org before storing. */
  readonly sourceRef: string;
  readonly externalRef: string;
  readonly occurredAt: Date;
  readonly kind: TransactionKind;
  /** `external_ref` of the sale a refund or chargeback reverses; null for a sale. */
  readonly refundOf: string | null;
  /** `amount.asset.id` is a canonical CAIP-19 id; its decimals come from this registry version. */
  readonly amount: Amount;
  readonly assetRegistryVersion: string;
  readonly supplyType: string | null;
  readonly buyer: BuyerInput | null;
  readonly agent: AgentInput | null;
  /** Non-fatal notes from the connector (e.g. a field it could not use); reported, not stored. */
  readonly warnings?: readonly string[];
}

export interface Invalid {
  readonly invalid: true;
  readonly reasons: readonly string[];
}

export const isInvalid = (x: NormalizedTransaction | Invalid): x is Invalid => "invalid" in x;

export interface Capabilities {
  readonly fields: readonly (keyof NormalizedTransaction)[];
  readonly evidenceKinds: readonly EvidenceKind[];
}

/** Declared now, implemented in a later brief. */
export interface ReconcileRequest {
  readonly orgId: string;
  readonly from: Date;
  readonly to: Date;
}
export interface ReconcileReport {
  readonly matched: number;
  readonly missingInLevyrail: readonly string[];
  readonly missingAtSource: readonly string[];
}
export type Reconcile = (db: Db, request: ReconcileRequest) => Promise<ReconcileReport>;

/** The shape every connector follows. `ingest` is the only writer. */
export interface Connector<Input = unknown> {
  readonly id: string;
  readonly rail: Rail;
  readonly observationSource: ObservationSource;
  capabilities(): Capabilities;
  /** Splits the input into source events. Throws `BatchError` if the batch itself is unusable. */
  parse(input: Input): RawInput[];
  normalize(raw: RawInput): NormalizedTransaction | Invalid;
  /** Only called after `normalize` succeeded. */
  evidence(raw: RawInput): EvidenceInput[];
  /** Keys that tie several sightings of one payment together (tx hash, payment id, ...). */
  correlationKeys(raw: RawInput): Record<string, string>;
  readonly reconcile?: Reconcile;
}

export class BatchError extends Error {
  override readonly name = "BatchError";
}

export type IngestStatus = "created" | "observed" | "duplicate" | "conflict" | "invalid";

export interface ConflictField {
  readonly field: string;
  readonly existing: string;
  readonly received: string;
}

export interface IngestResult {
  readonly status: IngestStatus;
  readonly index: number;
  readonly line?: number;
  readonly externalRef?: string;
  readonly transactionId?: string;
  readonly reasons: readonly string[];
  readonly conflicts?: readonly ConflictField[];
  /** Non-fatal notes (e.g. a wallet already linked to a different party). */
  readonly warnings: readonly string[];
}
