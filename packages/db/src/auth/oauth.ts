import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

/**
 * The database side of "sign in with Google / GitHub" (ADR-011 §2.1 to §2.4, migration 0072).
 * Both functions are executable by the database role `levyrail_auth` only (ADR-005a): pass the
 * auth routes' own connection, never the tenant pool, and call each as its own statement.
 * Every hash is a hex SHA-256; no state, token or cookie reaches the database.
 * Never log or return a database error's `detail` from these calls: it can hold the address.
 */
export type LoginProvider = "google" | "github";

const rows = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};

export interface OauthBeginLogin {
  readonly provider: LoginProvider;
  /** Hex SHA-256 of the `state` (32 random bytes). A state starts one flow. */
  readonly stateHash: string;
  /** Hex HMAC of the requesting IP. */
  readonly ipHmac: string;
  /** Lifetime of the flow in seconds: 1 to 600 (ADR-011 §2.1). */
  readonly ttlSeconds: number;
}

/** Stores the login flow that `start` is about to send to the provider. */
export async function oauthBeginLogin(db: Db, flow: OauthBeginLogin): Promise<void> {
  await db.execute(
    sql`select oauth_begin_login(${flow.provider}, ${flow.stateHash}, ${flow.ipHmac},
          make_interval(secs => ${flow.ttlSeconds}))`,
  );
}

/**
 * F14-4: whether a login flow of `provider` with this state is live (not used, not expired), read
 * only, so the callback can stop before it calls the provider. The consume in
 * `oauthCompleteLogin` still decides (ADR-011 §2.2): a flow can end between the two. Unknown,
 * used, expired, another provider's and a connect flow all answer `false`. Auth role only.
 */
export async function oauthLoginFlowLive(
  db: Db,
  stateHash: string,
  provider: LoginProvider,
): Promise<boolean> {
  const [r] = await rows<{ live: boolean }>(
    db,
    sql`select oauth_login_flow_live(${stateHash}, ${provider}) as live`,
  );
  return r?.live === true;
}

export interface OauthCompleteLogin {
  readonly stateHash: string;
  readonly provider: LoginProvider;
  /** The provider's stable subject: 1 to 255 printable ASCII characters, no space. */
  readonly subject: string;
  /**
   * The address, normalised as for a magic link, and ONLY when the provider says it is verified
   * (the route answers `email_not_verified` before it calls this).
   */
  readonly email: string;
  /** Hex SHA-256 of the one-time token (32 random bytes) the route made. */
  readonly tokenHash: string;
  /** Hex SHA-256 of the fresh cookie `__Host-levyrail_oauth` (60 seconds) of ADR-011 §2.2. */
  readonly bindingHash: string;
  readonly ipHmac: string;
  /** Lifetime of the one-time token in seconds: 1 to 60. */
  readonly tokenTtlSeconds: number;
}

/**
 * - `minted`: the flow is used up and the one-time token is stored; `signInWithMagicLink` with
 *   the same `bindingHash` signs the person in.
 * - `flow_invalid`: the state is unknown, expired, already used or of another provider (one
 *   answer). Nothing changed; a flow of another provider is still good for its own.
 * - `identity_conflict`: the subject is new and the person of that verified address already has
 *   another subject of this provider (ADR-011 §2.3). The flow is used up; no token.
 * For both refusals the route redirects with `oauth_failed`.
 */
export type OauthCompleteOutcome = "minted" | "flow_invalid" | "identity_conflict";

/**
 * The callback's one database step: consumes the flow and stores the one-time sign-in token with
 * the pending identity and the browser binding. It creates no person and no session.
 */
export async function oauthCompleteLogin(
  db: Db,
  c: OauthCompleteLogin,
): Promise<OauthCompleteOutcome> {
  const [r] = await rows<{ outcome: string }>(
    db,
    sql`select oauth_complete_login(${c.stateHash}, ${c.provider}, ${c.subject}, ${c.email},
          ${c.tokenHash}, ${c.bindingHash}, ${c.ipHmac},
          make_interval(secs => ${c.tokenTtlSeconds})) as outcome`,
  );
  const outcome = r?.outcome;
  if (outcome === "minted" || outcome === "flow_invalid" || outcome === "identity_conflict") {
    return outcome;
  }
  throw new Error("oauth_complete_login returned an unknown outcome");
}
