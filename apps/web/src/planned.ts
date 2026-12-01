/**
 * Operations the dashboard needs that `apps/api/openapi.json` does not carry yet
 * (`x-levyrail-status: planned`, docs/api-spec-v1.md §4.8 and §6.3). The shapes are written by
 * hand from that spec and are proposals until C3 adds the operations to the OpenAPI document.
 *
 * To replace one with the real thing: regenerate (`pnpm generate`), move the method to
 * `levyrail-api.ts` on top of the generated path, and delete its types here. Nothing else in the
 * app imports these paths. Until the route exists the API answers the generic 404.
 */
import { ApiProblem, type ApiClient } from "./api.js";
import type { ActionStatus } from "./levyrail-api.js";

/** `GET /v1/session` (§6.3). */
export interface Session {
  readonly user: { readonly id: string; readonly display_name: string; readonly email: string };
  readonly org: { readonly id: string; readonly name: string };
  readonly expires_at: string;
  readonly locked: boolean;
}

/** Query of `GET /v1/actions` (§4.8, §1.9). Tenant scope is never a parameter (hard rule 2). */
export interface ActionListQuery {
  readonly authorization_status?: string;
  readonly execution_status?: string;
  readonly verification_status?: string;
  readonly type?: string;
  readonly execution_mode?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

/** Cursor page of §1.9; `next_cursor` is null on the last page. */
export interface ActionList {
  readonly data: readonly ActionStatus[];
  readonly next_cursor: string | null;
}

export interface PlannedApi {
  getSession(): Promise<Session>;
  /**
   * Sign out. Once the server confirms it (204, or 401: the session was already gone) the client
   * scope is reset, so an answer issued under that session is discarded (ADR-002). A failure
   * that confirms nothing (network) leaves the scope alone: the same session is still live.
   */
  deleteSession(): Promise<void>;
  listActions(query?: ActionListQuery): Promise<ActionList>;
}

const LIST_KEYS = [
  "authorization_status",
  "execution_status",
  "verification_status",
  "type",
  "execution_mode",
  "limit",
  "cursor",
] as const satisfies readonly (keyof ActionListQuery)[];

/** Only the parameters of §4.8 are sent, whatever else the object carries (hard rule 2). */
function queryString(query: ActionListQuery): string {
  const q = new URLSearchParams();
  for (const name of LIST_KEYS) {
    const value = query[name];
    if (value !== undefined) q.set(name, String(value));
  }
  const text = q.toString();
  return text === "" ? "" : `?${text}`;
}

export function createPlannedApi(client: ApiClient): PlannedApi {
  return {
    getSession: () => client.request("GET", "/v1/session"),
    deleteSession: async () => {
      try {
        await client.request("DELETE", "/v1/session");
      } catch (err) {
        if (!(err instanceof ApiProblem && err.problem.status === 401)) throw err;
        client.resetScope();
        throw err;
      }
      client.resetScope();
    },
    listActions: (query = {}) => client.request("GET", `/v1/actions${queryString(query)}`),
  };
}

/**
 * Receipt additions of delegated mode (api-spec §4.9, ADR-004b §4, ADR-007 §2.6, §2.8), not in
 * the OpenAPI document yet. Every field is optional: a receipt from a server that does not send
 * one shows "not reported", never a default.
 */
/** A fractional exact value (ADR-004b §4): reduced, both parts integer strings. */
export interface Exact {
  readonly num: string;
  readonly den: string;
}

export type ReceiptAmount =
  | {
      readonly state: "known";
      readonly amount_micros: string;
      /** Open set: `provider_usage`, `provider_billing`, `server_cap`, `customer_estimate`, `customer_reported`, … */
      readonly basis?: string;
      /** The source of a reconciled figure (`level` in the OpenAPI document). */
      readonly level?: string;
      /** The exact value when it is fractional; `amount_micros` is then rounded up by the server. */
      readonly exact?: Exact;
    }
  | { readonly state: "pending"; readonly reserved_micros?: string }
  | { readonly state: "not_applicable"; readonly note: string };

/** The four cost values of ADR-004 §1 on a cost line; they are different values (hard rule 7). */
export interface CostValues {
  readonly estimated?: ReceiptAmount;
  readonly reserved?: ReceiptAmount;
  readonly metered?: ReceiptAmount;
  readonly reconciled?: ReceiptAmount;
}

/** The same two fields on the status answer of `GET /v1/actions/{id}` and of the list (§4.9). */
export type StatusAdditions = ReceiptAdditions;

export interface ReceiptAdditions {
  readonly execution_mode?: string;
  /** `null`, `self_reported`, `observed` or `verified`; only `verified` may be shown as verified. */
  readonly evidence_level?: string | null;
}
