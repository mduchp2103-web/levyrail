import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

const rows = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};

export interface NewMagicLink {
  /** Normalised address (ADR-005 §2.1 step 3); the database refuses any other form. */
  readonly email: string;
  /** Hex SHA-256 of the token. The token itself is never passed to the database. */
  readonly tokenHash: string;
  /** Hex HMAC of the requesting IP. */
  readonly ipHmac: string;
  readonly ttlSeconds: number;
  readonly maxLive: number;
}

/**
 * Stores a sign-in token unless the address is over its limits. `false` means "throttled": the
 * caller sends nothing and answers exactly as for `true` (ADR-005 §2.1 steps 4 and 6).
 *
 * For the caller (the auth route):
 * - call it in a READ COMMITTED transaction (other levels are refused) and commit before the
 *   e-mail is sent: the per-address lock is held until the transaction ends;
 * - SQLSTATE 55P03 (`magic_link_busy`) means the address lock could not be had in about 2 s:
 *   answer as for a success and send nothing;
 * - never log or return a database error's `detail`: it can hold the address and the token hash.
 */
export async function createMagicLink(db: Db, link: NewMagicLink): Promise<boolean> {
  const [r] = await rows<{ created: boolean }>(
    db,
    sql`select create_magic_link(${link.email}, ${link.tokenHash}, ${link.ipHmac},
          make_interval(secs => ${link.ttlSeconds}), ${link.maxLive}) as created`,
  );
  return r?.created === true;
}

/**
 * Consumes a token by its hash. Returns the address it was issued for, or null when the token is
 * unknown, expired or already used (one answer for all three). A token works once.
 *
 * "Once" holds at COMMIT: if the caller's transaction rolls back, the token is live again. So the
 * verify route sets no cookie and reveals nothing derived from the address before its commit
 * succeeded, and maps a serialization failure (40001, 40P01) to the same `invalid_token`.
 * The address returned here is not, by itself, proof of mailbox control to the database: any
 * runtime-role session can create a token for an address (see the decision on PR for #191).
 */
export async function consumeMagicLink(db: Db, tokenHash: string): Promise<string | null> {
  const [r] = await rows<{ email: string }>(
    db,
    sql`select email from consume_magic_link(${tokenHash})`,
  );
  return r?.email ?? null;
}
