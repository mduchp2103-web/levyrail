import { type Json, jcsSha256 } from "@levyrail/contracts";
import { VatFacts } from "@levyrail/contracts/api";
import { canonicalPayload, canonicalValue } from "./payload.js";

export const ACTION_SNAPSHOT_SCHEMA = "levyrail.action.v1";
/** ADR-006 §2.1: `<domain>.<verb>`. */
export const ACTION_TYPE_PATTERN = /^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,63}$/;

export type ExecutionMode = "managed" | "delegated";

export type Estimate =
  | {
      readonly state: "known";
      /** Integer micro-units as a decimal string; `"0"` is valid and explicit. Never a number. */
      readonly amount_micros: string;
      readonly currency: string;
      readonly basis: "customer_estimate" | "server_cap";
    }
  | { readonly state: "not_applicable"; readonly note: string };

export interface ActionTarget {
  readonly host: string;
  readonly url: string;
}

export interface ActionSnapshotInput {
  readonly action_type: string;
  readonly execution_mode: ExecutionMode;
  readonly org_id: string;
  readonly agent_id: string;
  /** Named by the adapter, e.g. `levyrail.http_request.v1`. */
  readonly payload_schema: string;
  readonly payload: unknown;
  readonly target: ActionTarget | null;
  readonly estimate: Estimate;
  /** RFC 3339, as stored. */
  readonly expires_at: string;
  /** `levyrail.vat_facts.v1` (ADR-012 §2.1), delegated only. Absent: the snapshot has no such key. */
  readonly vat?: VatFacts | undefined;
}

/** What an approver approves for a generic action (ADR-006 §2.8). `client_id` = `org_id`. */
export interface ActionSnapshot {
  readonly schema: typeof ACTION_SNAPSHOT_SCHEMA;
  readonly action_type: string;
  readonly execution_mode: ExecutionMode;
  readonly org_id: string;
  readonly client_id: string;
  readonly agent_id: string;
  readonly payload_schema: string;
  readonly payload: { readonly [key: string]: Json };
  readonly target: ActionTarget | null;
  readonly estimate: Estimate;
  readonly expires_at: string;
  /** Present only when the proposal stated VAT facts: never null (ADR-012 §2.1). */
  readonly vat?: VatFacts;
}

export const SNAPSHOT_ERROR_CODES = [
  "invalid_action_type",
  "invalid_estimate",
  "estimate_required",
  "invalid_field",
] as const;
export type SnapshotErrorCode = (typeof SNAPSHOT_ERROR_CODES)[number];

export class SnapshotError extends Error {
  override readonly name = "SnapshotError";
  constructor(
    readonly code: SnapshotErrorCode,
    readonly field: string,
  ) {
    super(`snapshot: ${code} (${field})`);
  }
}

const MAX_MICROS = 9_223_372_036_854_775_807n;

/** Validates an estimate and returns it with exactly its own fields. */
export function checkedEstimate(e: Estimate): Estimate {
  // Runtime checks: the value may come from a request, whatever its static type says.
  const v = e as { state?: unknown; amount_micros?: unknown; currency?: unknown; basis?: unknown; note?: unknown }; // prettier-ignore
  if (v.state === "known") {
    if (
      typeof v.amount_micros !== "string" ||
      !/^(0|[1-9][0-9]{0,18})$/.test(v.amount_micros) ||
      BigInt(v.amount_micros) > MAX_MICROS
    ) {
      throw new SnapshotError("invalid_estimate", "estimate.amount_micros");
    }
    if (typeof v.currency !== "string" || !/^[A-Z]{3}$/.test(v.currency)) {
      throw new SnapshotError("invalid_estimate", "estimate.currency");
    }
    if (v.basis !== "customer_estimate" && v.basis !== "server_cap") {
      throw new SnapshotError("invalid_estimate", "estimate.basis");
    }
    return {
      state: "known",
      amount_micros: v.amount_micros,
      currency: v.currency,
      basis: v.basis,
    };
  }
  if (v.state === "not_applicable") {
    if (typeof v.note !== "string" || v.note.trim() === "") {
      throw new SnapshotError("invalid_estimate", "estimate.note");
    }
    return { state: "not_applicable", note: canonicalValue(v.note, "$.estimate.note") as string };
  }
  throw new SnapshotError("invalid_estimate", "estimate.state");
}

const str = (value: string, field: string): string => {
  if (typeof value !== "string" || value === "") throw new SnapshotError("invalid_field", field);
  return canonicalValue(value, `$.${field}`) as string;
};

/**
 * The VAT facts of a proposal, checked against the closed contract and returned with exactly
 * its own fields; `undefined` when none were given. A managed action carries none (ADR-012 §2.1).
 */
export function checkedVatFacts(vat: unknown, mode: ExecutionMode): VatFacts | undefined {
  if (vat === undefined) return undefined;
  const parsed = VatFacts.safeParse(vat);
  if (mode !== "delegated" || !parsed.success) throw new SnapshotError("invalid_field", "vat");
  return parsed.data;
}

/**
 * Builds the `levyrail.action.v1` snapshot and its hash: SHA-256 of the RFC 8785 form, lowercase
 * hex. The payload is canonicalised here again, so the hash never depends on the caller having
 * done it. A delegated action carries a known estimate (ADR-007 §2.6).
 */
export function actionSnapshot(input: ActionSnapshotInput): {
  snapshot: ActionSnapshot;
  hash: string;
} {
  if (typeof input.action_type !== "string" || !ACTION_TYPE_PATTERN.test(input.action_type)) {
    throw new SnapshotError("invalid_action_type", "action_type");
  }
  // Runtime check: the value may come from a request, whatever its static type says.
  const mode: string = input.execution_mode;
  if (mode !== "managed" && mode !== "delegated") {
    throw new SnapshotError("invalid_field", "execution_mode");
  }
  const estimate = checkedEstimate(input.estimate);
  if (input.execution_mode === "delegated" && estimate.state !== "known") {
    throw new SnapshotError("estimate_required", "estimate");
  }
  const orgId = str(input.org_id, "org_id");
  const snapshot: ActionSnapshot = {
    schema: ACTION_SNAPSHOT_SCHEMA,
    action_type: input.action_type,
    execution_mode: input.execution_mode,
    org_id: orgId,
    client_id: orgId,
    agent_id: str(input.agent_id, "agent_id"),
    payload_schema: str(input.payload_schema, "payload_schema"),
    payload: canonicalPayload(input.payload),
    target:
      input.target === null
        ? null
        : { host: str(input.target.host, "target.host"), url: str(input.target.url, "target.url") },
    estimate,
    expires_at: str(input.expires_at, "expires_at"),
  };
  // The key exists only with facts: every snapshot without them hashes as it always did.
  const vat = checkedVatFacts(input.vat, input.execution_mode);
  const withVat: ActionSnapshot = vat === undefined ? snapshot : { ...snapshot, vat };
  return { snapshot: withVat, hash: jcsSha256(withVat) };
}

/**
 * The idempotency fingerprint of a generic propose (ADR-006 §2.8, ADR-001 §5): what the client
 * sent, canonicalised; ids, `expires_at` and timestamps are not part of it.
 */
export function proposeFingerprint(input: {
  readonly type: string;
  readonly execution_mode: ExecutionMode;
  readonly payload: unknown;
  readonly estimate: unknown;
  /** The VAT facts as sent; part of the fingerprint only when given (ADR-012 §2.1). */
  readonly vat?: unknown;
}): string {
  return jcsSha256({
    type: input.type,
    execution_mode: input.execution_mode,
    payload: canonicalPayload(input.payload),
    estimate: canonicalValue(input.estimate, "$.estimate"),
    ...(input.vat === undefined ? {} : { vat: canonicalValue(input.vat, "$.vat") }),
  });
}
