import { sql } from "drizzle-orm";
import { type SealedSecret, scopesParam } from "../actions/connectors.js";
import type { ShopifyReadScope } from "../schema.js";
import type { Db } from "../db.js";
import { withOrg } from "../tenancy.js";

/**
 * The database side of the read-only connect buttons (ADR-011 §2.4 and §2.5, migration 0083).
 * The three functions run on the tenant pool. A flow belongs to the org of the session that
 * started it; nothing the provider answers chooses or changes that org (hard rule 2).
 * Every hash is a hex SHA-256; no state and no token reaches the database unsealed.
 */
/**
 * `google` is the Search Console connect (ADR-011b): its flow's `host` is the canonical site URL
 * and the account it stores has provider `search_console` (seal the secret for that provider).
 */
export type ConnectFlowProvider = "notion" | "shopify" | "webflow" | "google" | "discord" | "teams";

const rows = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};
const bytes = (v: Uint8Array): Buffer => Buffer.from(v.buffer, v.byteOffset, v.byteLength);

export interface OauthBeginConnect {
  readonly userId: string;
  readonly sessionId: string;
  readonly provider: ConnectFlowProvider;
  /** Hex SHA-256 of the `state` (32 random bytes). A state starts one flow. */
  readonly stateHash: string;
  /** The Shopify shop (`name.myshopify.com`), the Search Console site of `google`; else null. */
  readonly host: string | null;
  /** Lifetime of the flow in seconds: 1 to 600 (ADR-011 §2.1). */
  readonly ttlSeconds: number;
}

/**
 * Stores the connect flow that `start` is about to send to the provider, for `orgId` (from the
 * session, never from the request). `not_allowed`: `sessionId` is not a live session of exactly
 * this user and org, the user is not an owner or admin of the org (ADR-017 §2.2), or the org is
 * locked; nothing is stored. `connector_limit` (`google` only):
 * the org already has 50 live Search Console accounts (ADR-011b §2.1); nothing is stored.
 */
export async function oauthBeginConnect(
  db: Db,
  orgId: string,
  flow: OauthBeginConnect,
): Promise<"begun" | "not_allowed" | "connector_limit"> {
  const [r] = await withOrg(db, orgId, (tx) =>
    rows<{ outcome: string }>(
      tx,
      sql`select oauth_begin_connect(${flow.userId}::uuid, ${flow.sessionId}::uuid,
            ${flow.provider}, ${flow.stateHash}, ${flow.host},
            make_interval(secs => ${flow.ttlSeconds})) as outcome`,
    ),
  );
  const outcome = r?.outcome;
  if (outcome === "begun" || outcome === "not_allowed" || outcome === "connector_limit") {
    return outcome;
  }
  throw new Error("oauth_begin_connect returned an unknown outcome");
}

/** A connect flow before it is completed: whose it is and, for Shopify, which shop. */
export interface ConnectFlowFound {
  readonly orgId: string;
  readonly host: string | null;
}

/**
 * The live, unconsumed connect flow of this state and provider, or null (unknown, expired, used,
 * a login flow, another provider: one answer). It consumes nothing. The callback has no session:
 * the state, already matched to the browser's cookie by the route, is the credential.
 */
export async function oauthFindConnect(
  db: Db,
  stateHash: string,
  provider: ConnectFlowProvider,
): Promise<ConnectFlowFound | null> {
  const [r] = await rows<{ org_id: string; host: string | null }>(
    db,
    sql`select org_id, host from oauth_find_connect(${stateHash}, ${provider})`,
  );
  return r === undefined ? null : { orgId: r.org_id, host: r.host };
}

export interface OauthCompleteConnect {
  readonly stateHash: string;
  readonly provider: ConnectFlowProvider;
  /** The new account's id: the caller chooses it because the seal binds it. */
  readonly accountId: string;
  /** The org and host the secret was sealed for: those `oauthFindConnect` returned. */
  readonly orgId: string;
  readonly label: string;
  readonly host: string | null;
  readonly sealed: SealedSecret;
  /** Shopify only (F1 §5c): the granted read handles. Omitted or null stores none. */
  readonly readScopes?: readonly ShopifyReadScope[] | null;
}

/**
 * - `connected`: the flow is used up; the account and its sealed secret are stored, created by
 *   the flow's user.
 * - `flow_invalid`: the state is unknown, expired, already used or of another provider. Nothing
 *   changed.
 * - `not_allowed`: the flow's session is no longer live, its user is no longer of the org or no
 *   longer an owner or admin of it, or the org is locked. The flow is used up; nothing is stored.
 * - `connector_exists`: the org already has a live account of this provider, for `google` of this
 *   site (also when a concurrent connect won). The flow is used up; nothing is stored.
 * - `connector_limit` (`google` only): the org has 50 live Search Console accounts, counted under
 *   the org's lock. The flow is used up; nothing is stored.
 * An `orgId` or `host` that is not the flow's throws and changes nothing (the flow stays good).
 */
export type OauthConnectOutcome =
  "connected" | "flow_invalid" | "connector_exists" | "not_allowed" | "connector_limit";

/** The callback's one database statement: consumes the flow, checks, stores the account. */
export async function oauthCompleteConnect(
  db: Db,
  c: OauthCompleteConnect,
): Promise<OauthConnectOutcome> {
  const [r] = await rows<{ outcome: string }>(
    db,
    sql`select oauth_complete_connect(${c.stateHash}, ${c.provider}, ${c.accountId}::uuid,
          ${c.orgId}::uuid, ${c.label}, ${c.host}, ${c.sealed.keyId},
          ${bytes(c.sealed.nonce)}::bytea, ${bytes(c.sealed.ciphertext)}::bytea,
          ${scopesParam(c.readScopes)}::text[]) as outcome`,
  );
  const outcome = r?.outcome;
  if (
    outcome === "connected" ||
    outcome === "flow_invalid" ||
    outcome === "connector_exists" ||
    outcome === "not_allowed" ||
    outcome === "connector_limit"
  ) {
    return outcome;
  }
  throw new Error("oauth_complete_connect returned an unknown outcome");
}
