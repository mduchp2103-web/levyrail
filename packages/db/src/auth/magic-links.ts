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
 */
export async function consumeMagicLink(db: Db, tokenHash: string): Promise<string | null> {
  const [r] = await rows<{ email: string }>(
    db,
    sql`select email from consume_magic_link(${tokenHash})`,
  );
  return r?.email ?? null;
}
