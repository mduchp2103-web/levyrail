// The check of a pasted read-only key before it is stored (docs/debut/f1-connectors-spec.md §5b
// points 2 to 4). Pure: the caller supplies one bounded GET (no redirect, size cap, time-out) and
// this file decides which single request is made and what its answer means. It never sees a
// database and never returns or throws anything that holds the secret.

/** The answer of the one read: the HTTP status and, for a 200, the parsed JSON (else null). */
export type KeyCheckAnswer = { readonly status: number; readonly body: unknown } | "unavailable";

/** One GET of `https://<host><path>` with these headers. `"unavailable"`: no answer came. */
export type KeyCheckGet = (
  host: string,
  path: string,
  headers: Record<string, string>,
) => Promise<KeyCheckAnswer>;

export type KeyCheckProvider = "stripe" | "shopify" | "notion";

export interface KeyCheckInput {
  readonly provider: KeyCheckProvider;
  /** Shopify: the shop host; null for the others. */
  readonly host: string | null;
  readonly secret: string;
}

/**
 * `ok`: store it. `can_write`: the key's kind or its scopes say it can write. `refused`: the
 * provider refused it, or its answer does not show the read Levyrail needs. `unavailable`: no
 * usable answer (time-out, 429, 5xx); the person tries again. Nothing is stored unless `ok`.
 */
export type KeyCheckResult = "ok" | "can_write" | "refused" | "unavailable";

/** As the contract and the adapter take it: lower case, one label, at most 60 characters. */
const SHOPIFY_HOST = /^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$/;
export const KEY_CHECK_NOTION_VERSION = "2022-06-28";

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The Shopify read handles a key may hold (spec §5c point 1), in this fixed order: `read_orders`
 * serves `shopify.refund_order`, `read_products` `shopify.publish_product`, `read_content`
 * `shopify.publish_article`.
 */
export const SHOPIFY_READ_SCOPES = ["read_orders", "read_products", "read_content"] as const;
export type ShopifyReadScope = (typeof SHOPIFY_READ_SCOPES)[number];

const isShopifyReadScope = (h: string): h is ShopifyReadScope =>
  (SHOPIFY_READ_SCOPES as readonly string[]).includes(h);

/** The result and, for an `ok` Shopify key only, the granted read handles (§5c option (a)). */
export interface KeyCheckGrants {
  readonly result: KeyCheckResult;
  readonly readScopes: readonly ShopifyReadScope[];
}

const NONE: readonly ShopifyReadScope[] = [];

function shopifyScopes(body: unknown): KeyCheckGrants {
  const refused = { result: "refused", readScopes: NONE } as const;
  if (!isObj(body) || !Array.isArray(body.access_scopes)) return refused;
  const handles: string[] = [];
  for (const s of body.access_scopes as unknown[]) {
    if (!isObj(s) || typeof s.handle !== "string") return refused;
    handles.push(s.handle);
  }
  if (handles.some((h) => h.includes("write_"))) return { result: "can_write", readScopes: NONE };
  // At least one of the three and no other handle (§5c point 1).
  if (handles.length === 0 || !handles.every(isShopifyReadScope)) return refused;
  return { result: "ok", readScopes: SHOPIFY_READ_SCOPES.filter((h) => handles.includes(h)) };
}

/**
 * Checks a pasted key with at most one GET, to the provider's fixed host or the validated shop
 * host and no other. What it cannot prove is stated in the spec (§5b point 3): for Stripe and
 * Notion "cannot write" rests on the key's kind and the person's confirmation.
 */
export async function checkPastedKey(
  input: KeyCheckInput,
  get: KeyCheckGet,
): Promise<KeyCheckResult> {
  return (await checkPastedKeyGrants(input, get)).result;
}

/** As `checkPastedKey`, with the granted Shopify read handles for an `ok` key (§5c option (a)). */
export async function checkPastedKeyGrants(
  input: KeyCheckInput,
  get: KeyCheckGet,
): Promise<KeyCheckGrants> {
  const no = (result: KeyCheckResult): KeyCheckGrants => ({ result, readScopes: NONE });
  let host: string;
  let path: string;
  let headers: Record<string, string>;
  let read: (body: unknown) => KeyCheckGrants;
  if (input.provider === "shopify") {
    if (input.host === null || !SHOPIFY_HOST.test(input.host)) return no("refused");
    host = input.host;
    path = "/admin/oauth/access_scopes.json";
    headers = { "x-shopify-access-token": input.secret };
    read = shopifyScopes;
  } else {
    if (input.host !== null) return no("refused");
    if (input.provider === "stripe") {
      // Only a restricted key (`rk_`) can be read-only; a secret key is refused without a call.
      if (!input.secret.startsWith("rk_")) return no("can_write");
      host = "api.stripe.com";
      path = "/v1/refunds?limit=1";
      headers = { authorization: `Bearer ${input.secret}` };
      read = () => no("ok");
    } else {
      host = "api.notion.com";
      path = "/v1/users/me";
      headers = {
        authorization: `Bearer ${input.secret}`,
        "notion-version": KEY_CHECK_NOTION_VERSION,
      };
      read = (body) => no(isObj(body) && body.type === "bot" ? "ok" : "refused");
    }
  }
  let answer: KeyCheckAnswer;
  try {
    answer = await get(host, path, headers);
  } catch {
    // Never the cause: an error text could hold a header.
    return no("unavailable");
  }
  if (answer === "unavailable") return no("unavailable");
  if (answer.status === 200) return read(answer.body);
  if (answer.status >= 400 && answer.status < 500 && answer.status !== 429) return no("refused");
  return no("unavailable");
}
