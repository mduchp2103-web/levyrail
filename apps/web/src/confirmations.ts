/**
 * Confirmations of an action receipt (ADR-034 §3, api-spec §6.6j): the list, the agency's own
 * confirmation and its withdrawal, and the request for a link to the client. Session only, CSRF
 * from the client. The org, the client and the person are never parameters (hard rule 2): the
 * body is `{ as: "agency" }`, `{ withdraws }` or `{}`.
 */
import type { ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";
import { fillPath } from "./levyrail-api.js";

export type ConfirmationList = components["schemas"]["ConfirmationList"];
export type ConfirmationV1 = components["schemas"]["ConfirmationV1"];
export type ConfirmationLinkRequest = components["schemas"]["ConfirmationLinkRequestV1"];

export interface ConfirmationsApi {
  listConfirmations(actionId: string): Promise<ConfirmationList>;
  confirmAsAgency(actionId: string): Promise<ConfirmationV1>;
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
    confirmAsAgency: (actionId) =>
      client.request<ConfirmationV1>("POST", fillPath(LIST, { id: actionId }), { as: "agency" }),
    withdrawConfirmation: (actionId, confirmationId) =>
      client.request<ConfirmationV1>("POST", fillPath(LIST, { id: actionId }), {
        withdraws: confirmationId,
      }),
    requestConfirmationLink: (actionId) =>
      client.request<ConfirmationLinkRequest>("POST", fillPath(REQUESTS, { id: actionId }), {}),
  };
}

type Listed = ConfirmationList["data"][number];

/** One party's row: its active confirmation, if any, and its last withdrawn one for the history. */
export interface PartyState {
  readonly active: Listed | null;
  readonly lastWithdrawn: { readonly confirmed: Listed; readonly withdrawn: Listed } | null;
}

/**
 * The latest state of each party (§3.3): the badge shows the latest; an earlier, withdrawn
 * confirmation is one history line. A confirmation the `state` list does not name, or a row it
 * names that is not in `data`, is ignored rather than guessed.
 */
export function partyState(list: ConfirmationList, as: "agency" | "client"): PartyState {
  const byId = new Map(list.data.map((c) => [c.id, c]));
  let active: Listed | null = null;
  let lastWithdrawn: PartyState["lastWithdrawn"] = null;
  for (const s of list.state) {
    if (s.as !== as) continue;
    const confirmed = byId.get(s.confirmation_id);
    if (confirmed === undefined || confirmed.as !== as || confirmed.withdraws !== null) continue;
    if (s.status === "active") active = confirmed;
    else {
      const withdrawn = list.data.find((c) => c.withdraws === confirmed.id);
      if (withdrawn !== undefined) lastWithdrawn = { confirmed, withdrawn };
    }
  }
  return { active, lastWithdrawn };
}
