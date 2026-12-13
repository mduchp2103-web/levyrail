import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { API_KEY_SCOPES, type MemberRole, apiKeys } from "../schema.js";
import { memberRole } from "./roles.js";

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export class ApiKeyError extends Error {
  override readonly name = "ApiKeyError";
  /** Callers answer 401 for every reason; the reason is for logs only (never the key). */
  constructor(
    readonly reason: "malformed" | "unknown" | "wrong_mode" | "bad_secret" | "revoked" | "expired",
  ) {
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
  /**
   * The person creating the key through the product (ADR-005 §2.9), with the limit of live keys
   * of the org from the API's configuration. Both or neither: a key with a creator is always
   * counted. The key is created in the org of the transaction (`withOrg(orgId)`), and a human
   * key (`userId`) must be the creator's own.
   */
  readonly createdBy?: { readonly userId: string; readonly maxLiveKeys: number };
  /**
   * A trial key (ADR-005 §10): an agent key that stops working 24 hours after it is made. The
   * time is the database's and nothing about it is the caller's choice. Agent keys only.
   */
  readonly trial?: boolean;
  /**
   * A sandbox key (ADR-014 §2.1): its actions are sandbox actions, held against the sandbox
   * budget and unseen by real keys. Agent keys only; fixed when the key is made.
   */
  readonly sandbox?: boolean;
}

/** The org already has `maxLiveKeys` unrevoked keys (the route answers `409 key_limit_reached`). */
export class ApiKeyLimitError extends Error {
  override readonly name = "ApiKeyLimitError";
  constructor(options?: { cause?: unknown }) {
    super("the organization has reached its limit of live API keys", options);
  }
}

/** SQLSTATE raised by the database when the limit of live keys is reached (migration 0033). */
export const KEY_LIMIT_SQLSTATE = "LRK01";

function hasSqlState(e: unknown, code: string): boolean {
  for (let x: unknown = e, depth = 0; x instanceof Error && depth < 8; x = x.cause, depth++) {
    if ((x as { code?: unknown }).code === code) return true;
  }
  return false;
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
  /** Trial keys only (ADR-005 §10): when the key stops working. Null for every other key. */
  readonly expiresAt: Date | null;
  /** A sandbox key (ADR-014 §2.1). */
  readonly sandbox: boolean;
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
  const trial = options?.trial === true;
  if (trial && options.agentId === undefined) throw new RangeError("a trial key is an agent key");
  const sandbox = options?.sandbox === true;
  if (sandbox && options.agentId === undefined)
    throw new RangeError("a sandbox key is an agent key");
  const bytes = randomBytes(8);
  const suffix = Array.from(bytes, (b) => BASE36[b % 36]).join("");
  const prefix = `lr_${options?.mode ?? "test"}_${suffix}`;
  const secret = randomBytes(32).toString("base64url");
  const createdBy = options?.createdBy;
  if (createdBy !== undefined) {
    const max = createdBy.maxLiveKeys;
    if (!Number.isInteger(max) || max < 1 || max > 1000) {
      throw new RangeError("maxLiveKeys must be an integer from 1 to 1000");
    }
    // Transaction-local: the insert trigger refuses a key with a creator when this is missing.
    await db.execute(sql`select set_config('levyrail.max_live_keys', ${String(max)}, true)`);
  }
  let row: { id: string; expiresAt: Date | null } | undefined;
  try {
    [row] = await db
      .insert(apiKeys)
      .values({
        orgId,
        prefix,
        secretHash: hashSecret(pepper, secret),
        scopes: unique,
        agentId: options?.agentId ?? null,
        userId: options?.userId ?? null,
        createdByUserId: createdBy?.userId ?? null,
        sandbox,
        // `created_at` defaults to now() of the same transaction: exactly 24 hours apart, which
        // is the only expiry the insert trigger of 0070 lets through.
        ...(trial ? { expiresAt: sql`now() + interval '24 hours'` } : {}),
      })
      .returning({ id: apiKeys.id, expiresAt: apiKeys.expiresAt });
  } catch (e) {
    if (hasSqlState(e, KEY_LIMIT_SQLSTATE)) throw new ApiKeyLimitError({ cause: e });
    throw e;
  }
  if (row === undefined) throw new Error("api key insert returned no row");
  return { id: row.id, prefix, key: `${prefix}_${secret}`, expiresAt: row.expiresAt, sandbox };
}

export interface VerifiedApiKey {
  readonly orgId: string;
  /**
   * The API key's id; `null` when the principal is a dashboard session, which has no key (issue
   * #453). A column that references `api_keys` takes it as is: null, never an empty string.
   */
  readonly keyId: string | null;
  readonly scopes: readonly ApiKeyScope[];
  /** Agent keys only (ADR-001 §2); absent on human and tax-era keys. */
  readonly agentId?: string;
  /** Human keys only (approvers); absent on agent and tax-era keys. */
  readonly userId?: string;
  /**
   * The role of the key's user in the key's org (ADR-017 §2.1), read with the key on every
   * request, so a lowered role applies at once. Present exactly when `userId` is; an agent key
   * holds no role (the lookup's SQL `null` becomes an absent property here).
   */
  readonly role?: MemberRole;
  /**
   * Present (and true) only when the key's org is locked by the operator (ADR-005 §2.4): the
   * caller answers `403 account_locked` on every route. Read with the key, on every request.
   */
  readonly locked?: true;
  /**
   * Present (and true) only for a sandbox key (ADR-014 §2.1), read with the key on every
   * request. A human key and a dashboard session never have it (the table's check).
   */
  readonly sandbox?: true;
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
  // A process that knows its environment takes only its own keys (issue #849; ADR-005 §2.9): a
  // `lr_test_` key does not pass in production, nor a `lr_live_` key elsewhere. The word is the
  // public prefix, so the refusal reveals nothing; no mode given keeps the check by prefix only.
  if (options?.mode !== undefined && !m[1].startsWith(`lr_${options.mode}_`))
    throw new ApiKeyError("wrong_mode");
  const result: unknown = await db.execute(
    sql`select id, org_id, secret_hash, scopes, revoked_at, agent_id, user_id, locked, expired, sandbox, role from find_api_key(${m[1]})`,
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
        locked: unknown;
        expired: unknown;
        sandbox: unknown;
        role: string | null;
      }[];
    }
  ).rows[0];
  const given = Buffer.from(hashSecret(pepper, m[2]), "hex");
  const stored = Buffer.from(row?.secret_hash ?? DUMMY_HASH, "hex");
  const equal = given.length === stored.length && timingSafeEqual(given, stored);
  if (row === undefined) throw new ApiKeyError("unknown");
  if (!equal) throw new ApiKeyError("bad_secret");
  if (row.revoked_at !== null) throw new ApiKeyError("revoked");
  // A trial key past its 24 hours (ADR-005 §10), by the database clock of the lookup. The
  // function always answers a boolean (never null); a lookup without the column is one before
  // migration 0070, where no key expires.
  if (row.expired === true) throw new ApiKeyError("expired");
  return {
    orgId: row.org_id,
    keyId: row.id,
    // A key written before 0047 may still hold a retired scope: it is not handed on, so no
    // later route can come to mean something for it by accident (issue #207).
    scopes: row.scopes.filter((x): x is ApiKeyScope =>
      (API_KEY_SCOPES as readonly string[]).includes(x),
    ),
    ...(row.agent_id === null ? {} : { agentId: row.agent_id }),
    ...(row.user_id === null ? {} : { userId: row.user_id, role: memberRole(row.role) }),
    // Anything but a plain `false` counts as locked: an unreadable answer must not unlock.
    ...(row.locked === false ? {} : { locked: true as const }),
    ...(row.sandbox === true ? { sandbox: true as const } : {}),
  };
}

/**
 * Revokes a key of an org the caller may see. Logged in api_key_events and, with the person who
 * revokes (`revokedByUserId`, a user of the key's org), in auth_events, in the same transaction.
 */
export async function revokeApiKey(
  db: Db,
  keyId: string,
  at: Date = new Date(),
  options?: { readonly revokedByUserId?: string },
): Promise<"revoked" | "already_revoked"> {
  const by = options?.revokedByUserId ?? null;
  const result: unknown = await db.execute(
    sql`select revoke_api_key(${keyId}::uuid, ${at.toISOString()}::timestamptz, ${by}::uuid) as outcome`,
  );
  const outcome = (result as { rows: { outcome: "revoked" | "already_revoked" }[] }).rows[0]
    ?.outcome;
  if (outcome === undefined) throw new Error("revoke_api_key returned nothing");
  return outcome;
}
