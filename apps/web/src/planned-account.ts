/**
 * Account-side operations of the dashboard: API keys (api-spec §6.4, ADR-005 §2.9), usage (§6.5,
 * ADR-005 §2.10) and the kill switch (§4.6, ADR-008 §2.5). Shapes come from `generated/openapi.ts`
 * (the operations are `x-levyrail-status: implemented` there; a route exists only where the API
 * has its dependency wired, ADR-005a). A path that leaves the OpenAPI document stops this file
 * compiling. Which org is never a parameter: the API takes it from the session (hard rule 2).
 */
import type { ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";
import { fillPath } from "./levyrail-api.js";

/** An agent name as the API accepts it (C3's `CreateApiKeyRequest`). */
export const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
/**
 * The same rule for an `<input pattern>`. Browsers compile the attribute with the `v` flag, where
 * an unescaped "-" in a class is a syntax error and the whole pattern is then silently ignored.
 */
export const AGENT_NAME_PATTERN = "[A-Za-z0-9][A-Za-z0-9._\\-]{0,62}";
/**
 * A name that starts like an API key (`lr_live_…`, `lr_test_…`) fits `AGENT_NAME`, so a key pasted
 * into the name field would be sent and stored as a name (R10-F10). The form refuses it; the
 * contract's own rule is C3's.
 */
export function looksLikeKey(name: string): boolean {
  return /^lr_(?:live|test)_/i.test(name.trim());
}

type Schemas = components["schemas"];
/**
 * An API key as the screens read it. Looser than the generated `ApiKeyV1` (a union by kind with
 * its scopes as literals) on purpose: the screens show what they are given and do not rely on the
 * union. Every generated key must stay assignable to it (`generatedKeysFit` below).
 */
export interface ApiKey {
  readonly id: string;
  /** `lr_live_xxxxxxxx` or `lr_test_xxxxxxxx`: enough to recognise a key, useless as a credential. */
  readonly prefix: string;
  readonly kind: "agent" | "human";
  readonly agent_name?: string;
  /** A sandbox key (ADR-014 §2.1): agent keys only, fixed when the key is made. */
  readonly sandbox?: boolean;
  readonly user?: { readonly id: string; readonly display_name: string | null };
  readonly scopes: readonly string[];
  readonly created_at: string;
  readonly revoked_at: string | null;
  /** A trial key only (ADR-005 §10): when it stops working. Absent or null for every other key. */
  readonly expires_at?: string | null;
}
/** Scopes are fixed by kind, never chosen. */
export type NewApiKey = Schemas["CreateApiKeyRequest"];
/** The answer to a create: the only time the secret `key` exists outside the customer's hands. */
export interface CreatedApiKey extends ApiKey {
  readonly key: string;
}
type MustHold<T extends true> = T;
/** Compile-time only (no runtime): the generated shapes still fit the ones the screens read. */
export type GeneratedKeysFit = [
  MustHold<[Schemas["ApiKeyV1"]] extends [ApiKey] ? true : false>,
  MustHold<[Schemas["CreateApiKeyResponse"]] extends [CreatedApiKey] ? true : false>,
  MustHold<[Schemas["ListApiKeysResponse"]] extends [ApiKeyPage] ? true : false>,
];

/** Counts of actions, not money. */
export type Usage = Schemas["UsageResponse"];

export type SwitchState = "on" | "off";
export type KillSwitchStatus = Schemas["KillSwitchStatus"];
/**
 * What the dashboard sends: the generated request, narrowed so an `api_key` switch always names
 * its key and an `org` switch never does (api-spec §4.6).
 */
export type KillSwitchRequest =
  | { readonly scope: "org"; readonly state: SwitchState; readonly reason: string }
  | {
      readonly scope: "api_key";
      readonly api_key_id: string;
      readonly state: SwitchState;
      readonly reason: string;
    };
export type KillSwitchRecord = Schemas["KillSwitchRecord"];

export interface ApiKeyPage {
  readonly data: readonly ApiKey[];
  readonly next_cursor: string | null;
}

/**
 * Every key of the org: revoked keys stay in the list, so it can be longer than one page. A list
 * that does not end within `maxPages` is an error, never a silently shortened list.
 */
export async function listAllApiKeys(
  api: Pick<AccountApi, "listApiKeys">,
  maxPages = 20,
): Promise<readonly ApiKey[]> {
  const keys = new Map<string, ApiKey>(); // a key that moved between pages is listed once
  const asked = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const answer = await api.listApiKeys(cursor);
    for (const key of answer.data) keys.set(key.id, key);
    // null ends the list; so does a missing cursor (an API that does not page).
    const next = (answer as { next_cursor?: string | null }).next_cursor ?? null;
    if (next === null) return [...keys.values()];
    if (asked.has(next)) break; // the same cursor again: the list would never end
    asked.add(next);
    cursor = next;
  }
  throw new Error("the key list did not end");
}

export interface AccountApi {
  /** One page (up to 100 keys); `next_cursor` is null on the last one (api-spec §1.9). */
  listApiKeys(cursor?: string): Promise<ApiKeyPage>;
  /** Not idempotent by design (ADR-005 §2.9): never retried automatically. */
  createApiKey(body: NewApiKey): Promise<CreatedApiKey>;
  revokeApiKey(id: string): Promise<ApiKey>;
  getUsage(): Promise<Usage>;
  getKillSwitch(): Promise<KillSwitchStatus>;
  setKillSwitch(body: KillSwitchRequest): Promise<KillSwitchRecord>;
}

/** A path template that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

export function createAccountApi(client: ApiClient): AccountApi {
  return {
    listApiKeys: (cursor) =>
      client.request(
        "GET",
        `${route("/v1/api-keys")}?${new URLSearchParams({ limit: "100", ...(cursor === undefined ? {} : { cursor }) }).toString()}`,
      ),
    createApiKey: (body) => client.request("POST", route("/v1/api-keys"), body),
    revokeApiKey: (id) =>
      client.request("POST", fillPath(route("/v1/api-keys/{id}/revoke"), { id })),
    getUsage: () => client.request("GET", route("/v1/usage")),
    getKillSwitch: () => client.request("GET", route("/v1/kill-switch")),
    setKillSwitch: (body) => client.request("POST", route("/v1/kill-switch"), body),
  };
}
