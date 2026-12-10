import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

/** Rows deleted by one call of `auth_housekeeping()`, per table. */
export interface AuthHousekeepingCounts {
  readonly magicLinkTokens: number;
  readonly rateLimitBuckets: number;
  readonly sessions: number;
  readonly authEvents: number;
  /** Since migration 0098 (ADR-011 §2.1). */
  readonly oauthFlows: number;
}

/**
 * The only delete path on the sign-in tables (ADR-005 §2.8, migration 0049): magic-link tokens 24
 * hours after expiry, rate-limit buckets a day after their window, sessions and auth events 90
 * days after they ended; and OAuth flows 24 hours after expiry (ADR-011 §2.1, 0098). At most 10 000 rows per table per call; the database clock decides.
 */
export async function authHousekeeping(db: Db): Promise<AuthHousekeepingCounts> {
  const result: unknown = await db.execute(sql`select * from auth_housekeeping()`);
  const row = (result as { rows: Record<string, string | number>[] }).rows[0];
  if (row === undefined) throw new Error("auth_housekeeping returned no row");
  return {
    magicLinkTokens: Number(row.magic_link_tokens),
    rateLimitBuckets: Number(row.rate_limit_buckets),
    sessions: Number(row.sessions),
    authEvents: Number(row.auth_events),
    oauthFlows: Number(row.oauth_flows),
  };
}
