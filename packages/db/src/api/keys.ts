import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { API_KEY_SCOPES, apiKeys } from "../schema.js";

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export class ApiKeyError extends Error {
  override readonly name = "ApiKeyError";
  /** Callers answer 401 for every reason; the reason is for logs only (never the key). */
  constructor(readonly reason: "malformed" | "unknown" | "bad_secret" | "revoked") {
    super(`API key rejected: ${reason}`);
  }
}

const PEPPER_ENV = "LEVYRAIL_API_KEY_PEPPER";
const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";
/** `lr_test_` or `lr_live_`, 8 public characters, `_`, 43 base64url characters (32 random bytes). */
const KEY_RE = /^(lr_(?:test|live)_[0-9a-z]{8})_([A-Za-z0-9_-]{43})$/;

export interface ApiKeyOptions {
  /** Secret pepper (at least 32 characters). Defaults to LEVYRAIL_API_KEY_PEPPER. */
  readonly pepper?: string;
  readonly mode?: "test" | "live";
  /** Make an agent key (ADR-001 §2). */
  readonly agentId?: string;
  /** Make a human key (approver). */
  readonly userId?: string;
}

function pepperOf(o: ApiKeyOptions | undefined): string {
  const p = o?.pepper ?? process.env[PEPPER_ENV];
  if (p === undefined || p.length < 32) {
    throw new Error(`${PEPPER_ENV} must be set to a secret of at least 32 characters`);
  }
  return p;
}

const hashSecret = (pepper: string, secret: string): string =>
  createHmac("sha256", pepper).update(secret, "utf8").digest("hex");

export interface CreatedApiKey {
  readonly id: string;
  readonly prefix: string;
  /** The full key. Shown once: only its HMAC is stored. */
  readonly key: string;
}

/** Creates a key for `orgId`. Run inside `withOrg` when the connection is the app role. */
export async function createApiKey(
  db: Db,
  orgId: string,
  scopes: readonly ApiKeyScope[],
  options?: ApiKeyOptions,
): Promise<CreatedApiKey> {
  const pepper = pepperOf(options);
  const unique = [...new Set(scopes)];
  if (unique.length === 0) throw new RangeError("an API key needs at least one scope");
  const bytes = randomBytes(8);
  const suffix = Array.from(bytes, (b) => BASE36[b % 36]).join("");
  const prefix = `lr_${options?.mode ?? "test"}_${suffix}`;
  const secret = randomBytes(32).toString("base64url");
  const [row] = await db
    .insert(apiKeys)
    .values({
      orgId,
      prefix,
      secretHash: hashSecret(pepper, secret),
      scopes: unique,
      agentId: options?.agentId ?? null,
      userId: options?.userId ?? null,
    })
    .returning({ id: apiKeys.id });
  if (row === undefined) throw new Error("api key insert returned no row");
  return { id: row.id, prefix, key: `${prefix}_${secret}` };
}

export interface VerifiedApiKey {
  readonly orgId: string;
  readonly keyId: string;
  readonly scopes: readonly ApiKeyScope[];
  /** Agent keys only (ADR-001 §2); absent on human and tax-era keys. */
  readonly agentId?: string;
  /** Human keys only (approvers); absent on agent and tax-era keys. */
  readonly userId?: string;
}

const DUMMY_HASH = "0".repeat(64);

/**
 * Authenticates a presented key. The lookup is by the public prefix; the secret is compared
 * as HMAC against the stored HMAC in constant time. Unknown prefixes cost the same work.
 * Throws ApiKeyError (never includes the key). Works without an org context.
 */
export async function verifyApiKey(
  db: Db,
  presented: string,
  options?: ApiKeyOptions,
): Promise<VerifiedApiKey> {
  const pepper = pepperOf(options);
  const m = KEY_RE.exec(presented);
  if (m?.[1] === undefined || m[2] === undefined) throw new ApiKeyError("malformed");
  const result: unknown = await db.execute(
    sql`select id, org_id, secret_hash, scopes, revoked_at, agent_id, user_id from find_api_key(${m[1]})`,
  );
  const row = (
    result as {
      rows: {
        id: string;
        org_id: string;
        secret_hash: string;
        scopes: string[];
        revoked_at: Date | string | null;
        agent_id: string | null;
        user_id: string | null;
      }[];
    }
  ).rows[0];
  const given = Buffer.from(hashSecret(pepper, m[2]), "hex");
  const stored = Buffer.from(row?.secret_hash ?? DUMMY_HASH, "hex");
  const equal = given.length === stored.length && timingSafeEqual(given, stored);
  if (row === undefined) throw new ApiKeyError("unknown");
  if (!equal) throw new ApiKeyError("bad_secret");
  if (row.revoked_at !== null) throw new ApiKeyError("revoked");
  return {
    orgId: row.org_id,
    keyId: row.id,
    scopes: row.scopes as ApiKeyScope[],
    ...(row.agent_id === null ? {} : { agentId: row.agent_id }),
    ...(row.user_id === null ? {} : { userId: row.user_id }),
  };
}

/** Revokes a key of an org the caller may see (logged in api_key_events). */
export async function revokeApiKey(
  db: Db,
  keyId: string,
  at: Date = new Date(),
): Promise<"revoked" | "already_revoked"> {
  const result: unknown = await db.execute(
    sql`select revoke_api_key(${keyId}::uuid, ${at.toISOString()}::timestamptz) as outcome`,
  );
  const outcome = (result as { rows: { outcome: "revoked" | "already_revoked" }[] }).rows[0]
    ?.outcome;
  if (outcome === undefined) throw new Error("revoke_api_key returned nothing");
  return outcome;
}
