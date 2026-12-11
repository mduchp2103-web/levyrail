import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
import type { SealedSecret } from "./connectors.js";

const rowsOf = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};
const bytes = (b: Uint8Array) => Buffer.from(b);

export interface CmsSiteSecretRead {
  readonly siteId: string;
  readonly orgId: string;
  /** The site's URL now: its host is part of what the secret was sealed for. */
  readonly baseUrl: string;
  readonly sealed: SealedSecret;
}

/**
 * The sealed WordPress credential of site `siteId` of the session's org (`tx` is inside
 * `withOrg`), or null: the site is another org's, unknown, or has no stored credential
 * (migration 0104, issue #130 item 1). For the worker's CMS client only.
 *
 * Null is the ONLY case in which the caller may use the environment fallback of
 * `credential_ref`. A row that is returned and does not open (`openCmsSiteSecret` is null) is a
 * refusal: the action fails and nothing is sent (ADR-006 §2.2).
 */
export async function cmsSiteSecretFor(tx: Db, siteId: string): Promise<CmsSiteSecretRead | null> {
  const [r] = await rowsOf<{
    site_id: string;
    org_id: string;
    base_url: string;
    key_id: string;
    nonce: Uint8Array;
    ciphertext: Uint8Array;
  }>(tx, sql`select * from cms_site_secret_for(${siteId}::uuid)`);
  if (r === undefined) return null;
  return {
    siteId: r.site_id,
    orgId: r.org_id,
    baseUrl: r.base_url,
    sealed: { keyId: r.key_id, nonce: r.nonce, ciphertext: r.ciphertext },
  };
}

/**
 * Stores the sealed credential of a site, replacing the one it had. `owner` is the migration
 * owner's connection: no runtime role may run this (managed sites are the operator's to make).
 * The org is the site's own. Throws for an unknown site.
 */
export async function setCmsSiteSecret(
  owner: Db,
  siteId: string,
  sealed: SealedSecret,
): Promise<void> {
  await owner.execute(
    sql`select set_cms_site_secret(${siteId}::uuid, ${sealed.keyId},
                                   ${bytes(sealed.nonce)}::bytea, ${bytes(sealed.ciphertext)}::bytea)`,
  );
}
