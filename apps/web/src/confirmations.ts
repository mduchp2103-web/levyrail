/**
 * Confirmations of an action receipt (ADR-034 §3, api-spec §6.6j): the list, the agency's own
 * confirmation and its withdrawal, and the request for a link to the client. Session only, CSRF
 * from the client. The org, the client and the person are never parameters (hard rule 2): the
 * body is `{ as: "agency", receipt_version }`, `{ withdraws }` or `{}`.
 */
import type { ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";
import { fillPath } from "./levyrail-api.js";

export type ConfirmationList = components["schemas"]["ConfirmationList"];
export type ConfirmationV1 = components["schemas"]["ConfirmationV1"];
export type ConfirmationLinkRequest = components["schemas"]["ConfirmationLinkRequestV1"];

export interface ConfirmationsApi {
  listConfirmations(actionId: string): Promise<ConfirmationList>;
  /**
   * `receiptVersion`: the signed version the person sees, from the response that drew the page.
   * When the receipt has a newer one the answer is `409 receipt_version_changed` and nothing is
   * written (ADR-034 §3.2).
   */
  confirmAsAgency(actionId: string, receiptVersion: number): Promise<ConfirmationV1>;
  withdrawConfirmation(actionId: string, confirmationId: string): Promise<ConfirmationV1>;
  requestConfirmationLink(actionId: string): Promise<ConfirmationLinkRequest>;
}

/** A path template that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;
const LIST = route("/v1/actions/{id}/confirmations");
const REQUESTS = route("/v1/actions/{id}/confirmation-requests");

export function createConfirmationsApi(client: ApiClient): ConfirmationsApi {
  return {
    listConfirmations: (actionId) =>
      client.request<ConfirmationList>("GET", fillPath(LIST, { id: actionId })),
    confirmAsAgency: (actionId, receiptVersion) =>
      client.request<ConfirmationV1>("POST", fillPath(LIST, { id: actionId }), {
        as: "agency",
        receipt_version: receiptVersion,
      }),
    withdrawConfirmation: (actionId, confirmationId) =>
      client.request<ConfirmationV1>("POST", fillPath(LIST, { id: actionId }), {
        withdraws: confirmationId,
      }),
    requestConfirmationLink: (actionId) =>
      client.request<ConfirmationLinkRequest>("POST", fillPath(REQUESTS, { id: actionId }), {}),
  };
}

type Listed = ConfirmationList["data"][number];

/** One confirmation and, once withdrawn, the row that withdrew it. */
export interface ConfirmationItem {
  readonly confirmed: Listed;
  readonly withdrawal: Listed | null;
}

/** One party's confirmations: the one its badge shows, and every other one for the history. */
export interface PartyState {
  /** The newest active confirmation, or none. */
  readonly active: Listed | null;
  /** Every other confirmation of the party, newest first: other active ones and withdrawn ones. */
  readonly history: readonly ConfirmationItem[];
}

const newestFirst = (a: ConfirmationItem, b: ConfirmationItem) =>
  b.confirmed.confirmed_at.localeCompare(a.confirmed.confirmed_at);

/**
 * The latest state of **each** confirmation (§3.3): two people of the agency may both confirm,
 * and one withdrawing leaves the other active. The badge shows the party from its newest active
 * confirmation; the rest are history lines. A confirmation the `state` list does not name, or a
 * row it names that is not in `data`, is ignored rather than guessed.
 */
export function partyState(list: ConfirmationList, as: "agency" | "client"): PartyState {
  const byId = new Map(list.data.map((c) => [c.id, c]));
  const active: ConfirmationItem[] = [];
  const withdrawn: ConfirmationItem[] = [];
  for (const s of list.state) {
    if (s.as !== as) continue;
    const confirmed = byId.get(s.confirmation_id);
    if (confirmed === undefined || confirmed.as !== as || confirmed.withdraws !== null) continue;
    if (s.status === "active") active.push({ confirmed, withdrawal: null });
    else {
      // Only the party that confirmed can withdraw (§3.3): a row of the other party that names this
      // confirmation is not its withdrawal and is never shown as one (C10 T17).
      const withdrawal = list.data.find((c) => c.withdraws === confirmed.id && c.as === as);
      if (withdrawal !== undefined) withdrawn.push({ confirmed, withdrawal });
    }
  }
  active.sort(newestFirst);
  const [shown, ...others] = active;
  return {
    active: shown?.confirmed ?? null,
    history: [...others, ...withdrawn].sort(newestFirst),
  };
}
