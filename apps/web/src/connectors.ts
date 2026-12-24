/**
 * The org's connector accounts and the two ways to connect one from the dashboard, session only:
 * - `GET /v1/connectors/accounts` lists them, live and revoked, newest first (spec §6.6a);
 * - `DELETE /v1/connectors/accounts/{id}` revokes one and answers the same row, revoked;
 * - `POST /v1/connectors/oauth/notion/start` answers the provider's consent page (ADR-011 §2.5);
 * - `POST /v1/connectors/woocommerce/start { store }` answers the store's authorize page
 *   (ADR-011c, docs/connectors/woocommerce.md). Not in the OpenAPI document yet, so its path is
 *   written here by hand; while the API lacks it, the answer is the generic 404.
 * After a connect the API sends the browser to `/connectors?connected=<provider>` or
 * `/connectors?error=<code>`. Answers are read exactly as the contract
 * (`packages/contracts/src/api/connectors.ts`); another shape is `ApiProblem` 200
 * `invalid_response` and nothing is shown from it. No org or user id is ever sent: the org is the
 * session's (hard rule 2). No answer and no request of this page carries a secret.
 */
import { ApiProblem, type ApiClient } from "./api.js";
import { PROVIDERS } from "./ConnectorRead.js";
import type { components, paths } from "./generated/openapi.js";
import { fillPath } from "./levyrail-api.js";
import { isPathOf } from "./routes.js";

export type ConnectorAccount = components["schemas"]["ConnectorAccount"];
export interface ConnectorAccountPage {
  readonly data: readonly ConnectorAccount[];
  /** Rows exist beyond the 100 answered. */
  readonly more: boolean;
}

export const CONNECTORS_PATH = "/connections";

export interface ConnectorsApi {
  listConnectorAccounts: () => Promise<ConnectorAccountPage>;
  revokeConnectorAccount: (id: string) => Promise<ConnectorAccount>;
  /**
   * How many of the org's public links rest on the account now (`GET …/public-links`, ADR-037
   * §2), asked before a revoke. Absent: the page does not ask.
   */
  countPublicLinks?: (id: string) => Promise<number>;
  /**
   * Revokes the account and withdraws, in the same transaction, the public links that rest on it
   * (`DELETE …?withdraw_public_links=true`): the revoked row and the number withdrawn.
   */
  revokeAndWithdrawLinks?: (
    id: string,
  ) => Promise<{ readonly account: ConnectorAccount; readonly withdrawn: number }>;
  /** The provider's consent page, an https URL. */
  startNotionConnect: () => Promise<string>;
  /** The store's authorize page, an https URL. */
  startWooCommerceConnect: (store: string) => Promise<string>;
}

/** A path that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

const unreadable = () => new ApiProblem({ status: 200, code: "invalid_response" });

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

/** Only these keys, each present (a `.strict()` object of zod). */
const hasExactly = (x: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(x).length === keys.length && keys.every((k) => Object.hasOwn(x, k));

// The UUID of zod's `z.uuid()`, as `Uuid` of the contract.
const UUID =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
// `OutRfc3339` (zod's `z.iso.datetime()`): UTC only.
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const utc = (x: unknown): x is string =>
  typeof x === "string" && UTC.test(x) && !Number.isNaN(Date.parse(x));
const text = (x: unknown, min: number, max: number): x is string =>
  typeof x === "string" && x.length >= min && x.length <= max;

export function isConnectorAccount(x: unknown): x is ConnectorAccount {
  return (
    isObject(x) &&
    hasExactly(x, ["id", "provider", "label", "host", "created_at", "revoked_at"]) &&
    typeof x["id"] === "string" &&
    UUID.test(x["id"]) &&
    text(x["provider"], 1, 32) &&
    text(x["label"], 1, 80) &&
    (x["host"] === null || text(x["host"], 0, 2048)) &&
    utc(x["created_at"]) &&
    (x["revoked_at"] === null || utc(x["revoked_at"]))
  );
}

/** `RevokedConnectorAccount` (ADR-037 §2): the account plus how many public links the revoke withdrew. */
export type RevokedAccount = ConnectorAccount & { readonly withdrawn_public_links: number };
export function isRevokedConnectorAccount(x: unknown): x is RevokedAccount {
  if (!isObject(x) || !Object.hasOwn(x, "withdrawn_public_links")) return false;
  const { withdrawn_public_links: n, ...account } = x;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && isConnectorAccount(account);
}

/** `ConnectorAccountList`: at most 100 rows, no id twice. */
export function readAccountList(x: unknown): ConnectorAccountPage {
  if (!isObject(x) || !hasExactly(x, ["data", "more"]) || !Array.isArray(x["data"]))
    throw unreadable();
  const data: unknown[] = x["data"];
  if (data.length > 100 || !data.every(isConnectorAccount)) throw unreadable();
  if (new Set(data.map((a) => a.id)).size !== data.length) throw unreadable();
  if (typeof x["more"] !== "boolean") throw unreadable();
  return { data, more: x["more"] };
}

/** The address the browser may be sent to: https only, nothing else. */
export function isHttpsUrl(x: unknown): x is string {
  if (typeof x !== "string") return false;
  try {
    return new URL(x).protocol === "https:";
  } catch {
    return false;
  }
}

/** `ConnectorOAuthStartResponse`: exactly `{ authorize_url }`, an https URL. */
export function readStart(x: unknown): string {
  if (!isObject(x) || !hasExactly(x, ["authorize_url"]) || !isHttpsUrl(x["authorize_url"]))
    throw unreadable();
  return x["authorize_url"];
}

export async function listConnectorAccounts(client: ApiClient): Promise<ConnectorAccountPage> {
  return readAccountList(await client.request<unknown>("GET", route("/v1/connectors/accounts")));
}

/** The answer must be the account asked for, now revoked. */
export async function revokeConnectorAccount(
  client: ApiClient,
  id: string,
): Promise<RevokedAccount> {
  // `fillPath` keeps the id in its segment, and refuses an empty id or a dot segment.
  const path = fillPath(route("/v1/connectors/accounts/{id}"), { id });
  const answer = await client.request<unknown>("DELETE", path);
  // The answer of the route is always `RevokedConnectorAccount` (ADR-037 §2): the six fields of the
  // account and `withdrawn_public_links` (0 without the query). The list keeps the six.
  if (!isRevokedConnectorAccount(answer) || answer.id !== id || answer.revoked_at === null)
    throw unreadable();
  return answer;
}

const count = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;

/** `GET /v1/connectors/accounts/{id}/public-links`: `{ account_id, count }` of this account. */
export async function countPublicLinks(client: ApiClient, id: string): Promise<number> {
  const path = fillPath(route("/v1/connectors/accounts/{id}/public-links"), { id });
  const answer = await client.request<unknown>("GET", path);
  if (
    !isObject(answer) ||
    !hasExactly(answer, ["account_id", "count"]) ||
    answer["account_id"] !== id ||
    !count(answer["count"])
  )
    throw unreadable();
  return answer["count"];
}

/**
 * `DELETE /v1/connectors/accounts/{id}?withdraw_public_links=true`: the account, revoked, and
 * `withdrawn_public_links`, the number of links withdrawn with it (spec §6.6a, ADR-037 §2).
 */
export async function revokeAndWithdrawLinks(
  client: ApiClient,
  id: string,
): Promise<{ account: ConnectorAccount; withdrawn: number }> {
  const path = fillPath(route("/v1/connectors/accounts/{id}"), { id });
  const answer = await client.request<unknown>("DELETE", `${path}?withdraw_public_links=true`);
  if (!isObject(answer)) throw unreadable();
  const { withdrawn_public_links: withdrawn, ...account } = answer;
  if (
    !count(withdrawn) ||
    !isConnectorAccount(account) ||
    account.id !== id ||
    account.revoked_at === null
  )
    throw unreadable();
  return { account, withdrawn };
}

export async function startNotionConnect(client: ApiClient): Promise<string> {
  const path = fillPath(route("/v1/connectors/oauth/{provider}/start"), { provider: "notion" });
  return readStart(await client.request<unknown>("POST", path, {}));
}

export async function startWooCommerceConnect(client: ApiClient, store: string): Promise<string> {
  return readStart(
    await client.request<unknown>("POST", route("/v1/connectors/woocommerce/start"), { store }),
  );
}

export function createConnectorsApi(client: ApiClient): ConnectorsApi {
  return {
    listConnectorAccounts: () => listConnectorAccounts(client),
    revokeConnectorAccount: (id) => revokeConnectorAccount(client, id),
    countPublicLinks: (id) => countPublicLinks(client, id),
    revokeAndWithdrawLinks: (id) => revokeAndWithdrawLinks(client, id),
    startNotionConnect: () => startNotionConnect(client),
    startWooCommerceConnect: (store) => startWooCommerceConnect(client, store),
  };
}

/** The provider as a person reads it; a provider this page does not know keeps the API's word. */
export const providerName = (provider: string): string =>
  Object.hasOwn(PROVIDERS, provider) ? (PROVIDERS[provider] ?? provider) : provider;

/** The closed list after `/connectors?error=` (ADR-011 §2.1, F1b §5, ADR-011c). */
export const CONNECT_ERRORS = [
  "oauth_denied",
  "oauth_failed",
  "provider_unavailable",
  "scope_refused",
  "connector_exists",
  "credential_refused",
  "insufficient_role",
  "key_can_write",
  "key_check_failed",
  "rest_unavailable",
] as const;
export type ConnectorConnectError = (typeof CONNECT_ERRORS)[number];

const KEY_LEFT =
  "A key named Levyrail may be left in the store: revoke it under WooCommerce → Settings → Advanced → REST API.";
export const CONNECT_ERROR_SENTENCES: Readonly<Record<ConnectorConnectError, string>> = {
  oauth_denied: "The connection was cancelled at the provider. Nothing was connected.",
  // The address names no provider (a failed Notion and a failed store connect both come back as
  // `?error=oauth_failed`), so the store advice stays a conditional aside after the offer to try again: a store owner revokes the leftover key first.
  oauth_failed:
    "The connection did not complete. Nothing was connected. You can try again, after the next step if it applies to you. If you were connecting a WooCommerce store, a key named Levyrail may be left in it: revoke it under WooCommerce → Settings → Advanced → REST API.",
  provider_unavailable:
    "The provider could not be reached. Nothing was connected. Try again later.",
  scope_refused:
    "The access granted could change data, and Levyrail only connects read-only access. Nothing was connected.",
  connector_exists: "This account is already connected. Revoke it first to connect it again.",
  credential_refused: "The provider refused the access granted. Nothing was connected.",
  insufficient_role: "Only an owner or an admin can connect an account. Nothing was connected.",
  key_can_write: `The store's key could change data, and Levyrail only keeps read-only keys. Nothing was connected. ${KEY_LEFT}`,
  key_check_failed: `The store did not accept its new key, so nothing was connected. ${KEY_LEFT}`,
  rest_unavailable:
    "The store does not answer on the WooCommerce REST API. Turn on pretty permalinks and check that WooCommerce is active.",
};
export const UNKNOWN_CONNECT_ERROR = "The connection did not complete. Nothing was connected.";

const isConnectError = (x: string): x is ConnectorConnectError =>
  (CONNECT_ERRORS as readonly string[]).includes(x);

/** What the address said about the last connect, as the page shows it. */
export type ConnectResult =
  | { readonly kind: "connected"; readonly sentence: string }
  | { readonly kind: "error"; readonly sentence: string };

const connectedSentence = (provider: string): string => `Connected: ${providerName(provider)}.`;

/**
 * Whether the list backs a "connected" address: a link such as `/connectors?connected=notion` can be
 * typed by anyone, so the page says "Connected" only when a live account of that provider is listed.
 */
export function connectBackedByList(
  result: ConnectResult,
  accounts: readonly { provider: string; revoked_at: string | null }[],
): boolean {
  return (
    result.kind === "connected" &&
    accounts.some((a) => a.revoked_at === null && connectedSentence(a.provider) === result.sentence)
  );
}

/** The sentence for `?connected=` and `?error=`; an error wins, an unknown provider says nothing. */
export function connectResultOf(search: string): ConnectResult | null {
  const q = new URLSearchParams(search);
  const error = q.get("error");
  if (error !== null)
    return {
      kind: "error",
      sentence: isConnectError(error) ? CONNECT_ERROR_SENTENCES[error] : UNKNOWN_CONNECT_ERROR,
    };
  const connected = q.get("connected");
  if (connected !== null && Object.hasOwn(PROVIDERS, connected))
    return { kind: "connected", sentence: connectedSentence(connected) };
  return null;
}

let held: { owner: object; result: ConnectResult | null } | null = null;

/**
 * Reads `?connected=` or `?error=` once, then takes the query out of the address bar, so a reload
 * does not say it again. Later calls answer the same result until `forgetConnectResult`.
 * The result belongs to `owner`, the API (session) it was read under: another session, such as
 * another workspace in the same tab, never gets it.
 */
export function takeConnectResult(owner: object): ConnectResult | null {
  if (isPathOf(window.location.pathname, CONNECTORS_PATH) && window.location.search !== "") {
    held = { owner, result: connectResultOf(window.location.search) };
    window.history.replaceState(null, "", window.location.pathname);
  }
  if (held !== null && held.owner !== owner) held = null;
  return held?.result ?? null;
}
/** Shown once: a later visit of the page starts without it. */
export function forgetConnectResult(): void {
  held = null;
}

const owners = new Map<string, object>();
/**
 * The owner of a connect result (`takeConnectResult`): one stable object per org and user. The API
 * client does not change when a person switches workspace in a tab, so the session decides.
 */
export function connectResultOwner(orgId: string, userId: string): object {
  const key = JSON.stringify([orgId, userId]);
  let owner = owners.get(key);
  if (owner === undefined) {
    owner = {};
    owners.set(key, owner);
  }
  return owner;
}
