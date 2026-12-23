import type { CmsPublishSnapshot, CmsUnpublishSnapshot, Json } from "@levyrail/contracts";
import type { ActionSnapshot, ActionTarget, Estimate, ExecutionMode } from "./snapshot.js";

/** ADR-006 §2.3. Fixed per adapter, never per request. */
export interface Capabilities {
  /** Levyrail can perform the action itself. Required for `managed`. */
  readonly execute: boolean;
  /** Levyrail can read the effect back (`observe_result`). */
  readonly observe: boolean;
  /** A verification plan can exist whose checks may end in `VERIFIED` with stored evidence. */
  readonly verify: boolean;
  /** Levyrail can measure the cost itself. */
  readonly report_cost: boolean;
}

export interface Prepared {
  /** Named by the adapter, e.g. `levyrail.http_request.v1`. */
  readonly payload_schema: string;
  /** Canonical payload: what is hashed, stored and shown to the approver. */
  readonly payload: { readonly [key: string]: Json };
  readonly target: ActionTarget | null;
}

/** ADR-006 §2.6. */
export const CHECK_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
export interface PlannedCheck {
  readonly check: string;
  readonly params: Json;
}

/**
 * `detail`, on a result: the adapter's own full result, for the adapter's own attempt record
 * only (ADR-006 §2.4: `publish_attempts` stays the record of the WordPress adapter). It is never
 * stored generically, never hashed and never shown; generic code ignores it.
 */
export type ExecuteResult =
  | { readonly kind: "succeeded"; readonly external_action_id?: string; readonly detail?: unknown }
  /** Certainly not applied. */
  | { readonly kind: "failed"; readonly code: string; readonly detail?: unknown }
  /** May have been applied (hard rule 5: never resent). */
  | { readonly kind: "unknown"; readonly code: string; readonly detail?: unknown };

export type ObserveResult =
  | {
      readonly kind: "present";
      readonly evidence: Json;
      readonly external_action_id?: string;
      readonly detail?: unknown;
    }
  /** Never proves that nothing was written (ADR-001c §1). */
  | { readonly kind: "not_seen"; readonly evidence: Json; readonly detail?: unknown }
  | { readonly kind: "inconclusive"; readonly code: string };

export type ReportedCost =
  | { readonly state: "not_applicable"; readonly note: string }
  | {
      readonly state: "measured";
      readonly provider_id: string;
      readonly provider_request_id: string;
      readonly amount_micros: string;
      readonly currency: string;
    };

export type AnySnapshot = ActionSnapshot | CmsPublishSnapshot | CmsUnpublishSnapshot;

/** Supplied by the worker (bounded reader, CMS reader and writer). Typed by the slices that use them. */
export type AdapterPorts = Readonly<Record<string, unknown>>;

/** What an adapter call receives: always from the stored action, never from a request (rule 2). */
export interface AdapterContext {
  readonly org_id: string;
  readonly action_id: string;
  readonly snapshot: AnySnapshot;
  /** Name of a server-side secret; never the secret (rule 16). */
  readonly credential_ref: string | null;
  readonly ports: AdapterPorts;
}

/**
 * The only code that understands a payload (ADR-006 §2.2). No method opens a transaction, and
 * none that touches the network is called inside one (ADR-001c §2).
 */
export interface Adapter {
  /** Exact types, or the one domain the adapter serves (`custom` → every `custom.<verb>`). */
  readonly types: readonly string[] | { readonly domain: string };
  readonly modes: readonly ExecutionMode[];
  readonly capabilities: Capabilities;
  /**
   * A reverse type (ADR-020 §3.1): only the undo path builds its payload, from the original's
   * evidence. The propose route is to refuse it through `AdapterRegistry.undoOnly`, before any
   * mode or payload check, as `422 invalid_payload` with `detail` `undo_only_type` (amendment A1,
   * ADR-020 §6 item 5). Absent on every forward type; exact types only (checked at start-up).
   */
  readonly undo_only?: true;
  /**
   * Verify only (ADR-032 §3.2): present when every type of this adapter can be checked through
   * `POST /v1/verifications`. Exact types with the verify and observe capabilities only, never a
   * reverse type (checked at start-up).
   */
  readonly verify_only?: VerifyOnly;
  /** Pure. Validates and normalises a canonical payload; throws `AdapterPayloadError`. */
  prepare(payload: { readonly [key: string]: Json }): Prepared;
  /** No mutating call. `declared` is the customer's figure from the request, if any. */
  estimate(prepared: Prepared, declared: Estimate | null): Estimate;
  /** Pure. Empty when this snapshot cannot be verified. */
  verification_plan(snapshot: AnySnapshot): readonly PlannedCheck[];
  /** Managed only: exactly one mutating call, never retried. */
  execute?(ctx: AdapterContext): Promise<ExecuteResult>;
  /** Read-only. */
  observe_result?(ctx: AdapterContext): Promise<ObserveResult>;
  /** After a managed write. */
  report_cost?(ctx: AdapterContext): Promise<ReportedCost>;
}

/**
 * How a verify-only call names the object it checks (ADR-032 §3.2). Each function is pure and
 * reads `prepare`'s payload; `null` means the payload names no object.
 * - `in_payload`: the id is in `expected`; `object.id` is refused when it differs.
 * - `from_caller`: the caller must give `object.id`.
 * - `by_key`: the object is found by a key in the payload; `object.id` is refused.
 *
 * `canonicalObjectId`, when present, gives the provider's one spelling of an id (Notion's dashed
 * lower case), or `null` for a value that is no id; the route compares `object.id` with
 * `objectIdOf` only after it. Absent, ids compare as exact strings.
 */
export type VerifyObjectRule =
  | {
      readonly kind: "in_payload";
      objectIdOf(payload: { readonly [key: string]: Json }): string | null;
      readonly canonicalObjectId?: CanonicalObjectId;
    }
  | { readonly kind: "from_caller"; readonly canonicalObjectId?: CanonicalObjectId }
  | {
      readonly kind: "by_key";
      objectKeyOf(payload: { readonly [key: string]: Json }): string | null;
    };

/** The provider's one spelling of an object id, or `null` for a value that is no id. Pure. */
export type CanonicalObjectId = (id: string) => string | null;

/** A type's verify-only declaration (ADR-032 §3.2): the connector provider read, and its object rule. */
export interface VerifyOnly {
  readonly provider: string;
  readonly rule: VerifyObjectRule;
}

/** Whether `adapter` serves reverse types only (ADR-020 §3.1): absent or anything but `true` is no. */
export const isUndoOnly = (adapter: Adapter): boolean => adapter.undo_only === true;

/** A payload an adapter refuses. `code` comes from the adapter's closed list; no value is kept. */
export class AdapterPayloadError extends Error {
  override readonly name = "AdapterPayloadError";
  constructor(
    readonly code: string,
    readonly path: string,
  ) {
    super(`adapter payload: ${code} at ${path}`);
  }
}

/**
 * What the receipt shows for one action: a capability counts for observing and verifying only
 * when this snapshot has a plan (ADR-006 §2.3, note 2). An empty plan never reads as verifiable.
 */
export function effectiveCapabilities(adapter: Adapter, snapshot: AnySnapshot): Capabilities {
  const planned = adapter.verification_plan(snapshot).length > 0;
  return {
    execute: adapter.capabilities.execute,
    observe: adapter.capabilities.observe && planned,
    verify: adapter.capabilities.verify && planned,
    report_cost: adapter.capabilities.report_cost,
  };
}
