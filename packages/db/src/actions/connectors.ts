// F1 connectors (docs/debut/f1-connectors-spec.md §5, §5a; issue #789): a customer's read-only
// account at a provider, its sealed secret and the key that lets one provider object verify one
// action. The rules are the database's (migration 0059); this file calls them and reads rows.
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import {
  type ConnectorProvider,
  type ConnectorReconnectReason,
  type ShopifyReadScope,
  actions,
  connectorAccountObjects,
  connectorAccounts,
  connectorEvidenceKeys,
} from "../schema.js";
import { withOrg } from "../tenancy.js";
import { ActionError } from "./errors.js";
import { RECEIPT_PUBLICATION_ERROR_CODES, ReceiptPublicationError } from "./receipt-publication.js";

const rowsOf = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};
const codeOf = (e: unknown): string | undefined => {
  for (let x: unknown = e; x instanceof Error; x = x.cause) {
    const c = (x as { code?: unknown }).code;
    if (typeof c === "string") return c;
  }
  return undefined;
};
const date = (v: string | Date): Date => (v instanceof Date ? v : new Date(v));
const bytes = (v: Uint8Array): Buffer => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
/**
 * A list of read handles as a `text[]` literal parameter. JSON string escaping is not the array
 * literal's in general; it is enough here because the column's CHECK accepts only the three plain
 * handles of `SHOPIFY_READ_SCOPES`, so any element that would need other escaping is refused by
 * the database anyway.
 */
export const scopesParam = (v: readonly string[] | null | undefined): string | null =>
  v == null ? null : `{${v.map((x) => JSON.stringify(x)).join(",")}}`;

/**
 * The org already has a live account of this provider (one per provider in the beta). Also
 * the answer to an `id` that exists already: the server makes the id, so that is a retry.
 */
export class ConnectorAccountExists extends Error {
  override readonly name = "ConnectorAccountExists";
}

/** A value is refused by the database (label, host of the provider, sizes of the sealed secret). */
export class ConnectorAccountInvalid extends Error {
  override readonly name = "ConnectorAccountInvalid";
}

/** A secret as it is stored: AES-256-GCM, tag appended to the ciphertext. Never the plain text. */
export interface SealedSecret {
  readonly keyId: string;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
}

export interface ConnectorAccount {
  readonly id: string;
  readonly orgId: string;
  readonly provider: ConnectorProvider;
  readonly label: string;
  readonly host: string | null;
  /** A name, never a secret. */
  readonly credentialRef: string;
  readonly createdByUserId: string;
  readonly createdAt: Date;
  readonly revokedAt: Date | null;
  /**
   * Shopify only (F1 §5c): the read handles granted at connect. Null or empty means no scope,
   * never an implied grant. Null for every other provider.
   */
  readonly readScopes: readonly ShopifyReadScope[] | null;
  /**
   * Search Console only (ADR-011b §2.5): when Google refused the stored grant. Such an account is
   * not read any more; the person revokes it and connects again.
   */
  readonly needsReconnectAt: Date | null;
  /** HubSpot and Mailchimp only (set B): the provider's own account id, as proved at connect. */
  readonly providerAccountId: string | null;
  /** Airtable and Mailchimp only (set B): the bases or audiences allowed at connect. */
  readonly allowedObjectIds: readonly string[] | null;
}

type AccountRow = {
  readonly id: string;
  readonly org_id: string;
  readonly provider: string;
  readonly label: string;
  readonly host: string | null;
  readonly credential_ref: string;
  readonly created_by_user_id: string;
  readonly created_at: string | Date;
  readonly revoked_at: string | Date | null;
  readonly read_scopes: string[] | null;
  readonly needs_reconnect_at: string | Date | null;
  readonly provider_account_id: string | null;
  readonly allowed_object_ids: string[] | null;
};
const accountOf = (r: AccountRow): ConnectorAccount => ({
  id: r.id,
  orgId: r.org_id,
  provider: r.provider as ConnectorProvider,
  label: r.label,
  host: r.host,
  credentialRef: r.credential_ref,
  createdByUserId: r.created_by_user_id,
  createdAt: date(r.created_at),
  revokedAt: r.revoked_at === null ? null : date(r.revoked_at),
  readScopes: r.read_scopes as ShopifyReadScope[] | null,
  needsReconnectAt: r.needs_reconnect_at === null ? null : date(r.needs_reconnect_at),
  providerAccountId: r.provider_account_id,
  allowedObjectIds: r.allowed_object_ids,
});

/** True when the database's message, at any depth of `cause`, is F10-1's "no connect flow". */
const noFlow = (e: unknown): boolean => {
  for (let x: unknown = e; x instanceof Error; x = x.cause) {
    if (x.message.includes("no connect flow")) return true;
  }
  return false;
};

const mapped = (e: unknown): unknown => {
  switch (codeOf(e)) {
    case "42501":
      // F10-1: a binding with no live connect flow of this org, user and provider.
      return noFlow(e)
        ? new ActionError("forbidden", "connector binding: no connect flow for this binding")
        : new ActionError("forbidden", "connector account: not a user of this organization");
    case "P0002":
      return new ActionError("not_found", "connector account: not found");
    case "23505":
      return new ConnectorAccountExists("connector account: this provider is already connected");
    case "23514":
    case "22P02":
      return new ConnectorAccountInvalid("connector account: a value is refused");
    default:
      return e;
  }
};

/**
 * Connects an account of `orgId` (from the credential) as `userId`, a user of exactly that org,
 * with its secret already sealed for this `id`, org, provider and host (own transaction). An
 * agent key has no user and is `forbidden`.
 */
export async function connectConnectorAccount(
  db: Db,
  orgId: string,
  input: {
    readonly id: string;
    readonly userId: string;
    readonly provider: ConnectorProvider;
    readonly label: string;
    readonly host: string | null;
    readonly sealed: SealedSecret;
    /** Shopify only: the granted read handles. Omitted or null stores none. */
    readonly readScopes?: readonly ShopifyReadScope[] | null;
    /** HubSpot and Mailchimp only: the provider's account id the API proved. */
    readonly providerAccountId?: string | null;
    /** Airtable and Mailchimp only: the bases or audiences the person allowed. */
    readonly allowedObjectIds?: readonly string[] | null;
  },
): Promise<ConnectorAccount> {
  try {
    return await withOrg(db, orgId, async (tx) => {
      const [r] = await rowsOf<AccountRow>(
        tx,
        sql`select * from connect_connector_account(${input.id}::uuid, ${input.userId}::uuid,
              ${input.provider}, ${input.label}, ${input.host}, ${input.sealed.keyId},
              ${bytes(input.sealed.nonce)}::bytea, ${bytes(input.sealed.ciphertext)}::bytea,
              ${scopesParam(input.readScopes)}::text[], ${input.providerAccountId ?? null},
              ${scopesParam(input.allowedObjectIds)}::text[])`,
      );
      if (r === undefined) throw new Error("connect_connector_account returned no row");
      return accountOf(r);
    });
  } catch (e) {
    throw mapped(e);
  }
}

/**
 * Binds a Discord guild or a Teams tenant and its teams to `orgId` as `userId` (own transaction;
 * issue #1570, ADR-029 §2.4, ADR-030 §2.4). No secret is stored: the verifier's credential is the
 * deploy's own. A guild or a team live under another org's account is moved here (ADR-029 D-d4,
 * ADR-030 D-t5): the guild's old account, or the team's old row, is revoked or released `moved`,
 * that org gets one `connector.moved` event, and a Teams account with no team left is revoked
 * `moved`. A bind runs only in READ COMMITTED (`withOrg`'s). `null` is kept for a conflict the
 * function's locks leave out (none is expected): nothing was written, and the route answers the
 * generic `oauth_failed`. The org's own live account of
 * this guild or tenant is `ConnectorAccountExists`, a bad input `ConnectorAccountInvalid`.
 */
export async function connectConnectorBinding(
  db: Db,
  orgId: string,
  input: {
    /** The SHA-256 hex of the connect flow's state (F10-1): the flow is consumed by the binding. */
    readonly stateHash: string;
    readonly id: string;
    readonly userId: string;
    readonly provider: "discord" | "teams";
    readonly label: string;
    /** The guild id (Discord) or the tenant id (Teams). */
    readonly host: string;
    /** Teams only: 1 to 50 team ids the API proved the person owns. Discord: null. */
    readonly objectIds: readonly string[] | null;
  },
): Promise<ConnectorAccount | null> {
  try {
    return await withOrg(db, orgId, async (tx) => {
      const [r] = await rowsOf<AccountRow>(
        tx,
        sql`select * from connect_connector_binding(${input.stateHash}, ${input.id}::uuid, ${input.userId}::uuid,
              ${input.provider}, ${input.label}, ${input.host}, ${scopesParam(input.objectIds)}::text[])`,
      );
      if (r === undefined) throw new Error("connect_connector_binding returned no row");
      return (r.id as string | null) === null ? null : accountOf(r);
    });
  } catch (e) {
    throw mapped(e);
  }
}

/**
 * Revokes an account of `orgId` as `userId` and deletes its secret (own transaction). Revoking
 * a revoked account changes nothing; an account of another org is `not_found`.
 *
 * ADR-037 §2: the public links resting on the account stay public unless `withdrawLinks` is true;
 * then they are withdrawn in the same transaction as the revoke (migration 0159), by an owner or
 * admin only (anyone else is `forbidden` and nothing is revoked). `withdrawn` is how many were
 * withdrawn: 0 when not asked.
 */
export async function revokeConnectorAccount(
  db: Db,
  orgId: string,
  input: { readonly userId: string; readonly accountId: string; readonly withdrawLinks?: boolean },
): Promise<ConnectorAccount & { readonly withdrawn: number }> {
  try {
    return await withOrg(db, orgId, async (tx) => {
      // The withdrawal first: it locks action rows and then the revoke locks the account, the
      // order a verifier's insert takes them in (action, then account), so the two cannot
      // deadlock. The result is the same, since a page rests on an account live at its read.
      let withdrawn = 0;
      if (input.withdrawLinks === true) {
        const [w] = await rowsOf<{ n: number }>(
          tx,
          sql`select withdraw_connector_account_links(${input.userId}::uuid, ${input.accountId}::uuid) as n`,
        );
        withdrawn = w?.n ?? 0;
      }
      const [r] = await rowsOf<AccountRow>(
        tx,
        sql`select * from revoke_connector_account(${input.userId}::uuid, ${input.accountId}::uuid)`,
      );
      if (r === undefined) throw new Error("revoke_connector_account returned no row");
      return { ...accountOf(r), withdrawn };
    });
  } catch (e) {
    throw withdrawalMapped(e) ?? mapped(e);
  }
}

/**
 * A refusal of withdraw_connector_account_links, by its message: the role refusal is `forbidden`
 * with its own reason; a refusal of set_receipt_publication under it (`<code>: …`, none expected
 * for a withdrawal) is that module's `ReceiptPublicationError`, never `ConnectorAccountInvalid`.
 */
const withdrawalMapped = (e: unknown): Error | undefined => {
  for (let x: unknown = e, depth = 0; x instanceof Error && depth < 8; x = x.cause, depth++) {
    if (x.message.startsWith("receipt publication: only an owner or admin"))
      return new ActionError(
        "forbidden",
        "connector account: only an owner or admin may withdraw public receipts",
      );
    const code = RECEIPT_PUBLICATION_ERROR_CODES.find((c) => x.message.startsWith(`${c}:`));
    if (code !== undefined)
      return new ReceiptPublicationError(code, x.message.slice(code.length + 1).trim(), {
        cause: e,
      });
  }
  return undefined;
};

/**
 * ADR-037 §2: how many public links of the session's org rest on `accountId` (the number the
 * dashboard shows before a revoke). Call it inside `withOrg`; another org's account and an unknown
 * id are 0.
 */
export async function connectorAccountPublicLinks(tx: Db, accountId: string): Promise<number> {
  const [r] = await rowsOf<{ n: number }>(
    tx,
    sql`select connector_account_public_links(${accountId}::uuid) as n`,
  );
  return r?.n ?? 0;
}

const accountColumns = {
  id: connectorAccounts.id,
  org_id: connectorAccounts.orgId,
  provider: connectorAccounts.provider,
  label: connectorAccounts.label,
  host: connectorAccounts.host,
  credential_ref: connectorAccounts.credentialRef,
  created_by_user_id: connectorAccounts.createdByUserId,
  created_at: connectorAccounts.createdAt,
  revoked_at: connectorAccounts.revokedAt,
  read_scopes: connectorAccounts.readScopes,
  needs_reconnect_at: connectorAccounts.needsReconnectAt,
  provider_account_id: connectorAccounts.providerAccountId,
  allowed_object_ids: connectorAccounts.allowedObjectIds,
};

/** The providers of which an org holds one live account per host: a site, a guild, a tenant, a store. */
const PER_HOST: readonly ConnectorProvider[] = [
  "search_console",
  "discord",
  "teams",
  "woocommerce",
];

/**
 * The live account of `orgId` at `provider`, or null. `tx` is inside `withOrg(orgId)`. For
 * `search_console` an org has one account per site, for `discord` and `teams` one per guild
 * or tenant, and for `woocommerce` one per store: `host` (the canonical site URL, the guild id, the
 * tenant id, the store's host name) selects it, and without it the answer is null. Every other
 * provider ignores `host`.
 */
export async function connectorAccountFor(
  tx: Db,
  orgId: string,
  provider: ConnectorProvider,
  host: string | null = null,
): Promise<ConnectorAccount | null> {
  const perHost = PER_HOST.includes(provider);
  if (perHost && host === null) return null;
  const [r] = await tx
    .select(accountColumns)
    .from(connectorAccounts)
    .where(
      and(
        eq(connectorAccounts.orgId, orgId),
        eq(connectorAccounts.provider, provider),
        isNull(connectorAccounts.revokedAt),
        perHost && host !== null ? eq(connectorAccounts.host, host) : undefined,
      ),
    );
  return r === undefined ? null : accountOf(r);
}

/**
 * The live Teams account of `orgId` that a team is bound to, or null (ADR-030 §2.4): the team's live,
 * unreleased row of this org, joined to its live account, as the worker's Teams read finds it. A
 * Teams payload names a team, not the tenant that is the account's `host`, so `connectorAccountFor`
 * cannot select it. More than one live binding (the database does not forbid the same team id
 * under two tenants of one org) is null: this function never picks one. `tx` is inside
 * `withOrg(orgId)`. ADR-032 §3.4: the verify-only route stores this account.
 */
export async function connectorAccountForTeam(
  tx: Db,
  orgId: string,
  teamId: string,
): Promise<ConnectorAccount | null> {
  const rows = await tx
    .select(accountColumns)
    .from(connectorAccountObjects)
    .innerJoin(connectorAccounts, eq(connectorAccounts.id, connectorAccountObjects.accountId))
    .where(
      and(
        eq(connectorAccountObjects.orgId, orgId),
        eq(connectorAccountObjects.provider, "teams"),
        eq(connectorAccountObjects.objectId, teamId),
        isNull(connectorAccountObjects.releasedAt),
        eq(connectorAccounts.provider, "teams"),
        eq(connectorAccounts.orgId, orgId),
        isNull(connectorAccounts.revokedAt),
      ),
    )
    .limit(2);
  const [r] = rows;
  return rows.length !== 1 || r === undefined ? null : accountOf(r);
}

/** Every account of `orgId`, live and revoked, newest first. `tx` is inside `withOrg(orgId)`. */
export async function listConnectorAccounts(tx: Db, orgId: string): Promise<ConnectorAccount[]> {
  const rows = await tx
    .select(accountColumns)
    .from(connectorAccounts)
    .where(eq(connectorAccounts.orgId, orgId))
    .orderBy(sql`${connectorAccounts.createdAt} desc, ${connectorAccounts.id}`);
  return rows.map(accountOf);
}

/**
 * - `marked`: the account is marked and its `connector.needs_reconnect` event is written, in one
 *   transaction (hard rule 3).
 * - `already_marked`: it was marked before; nothing changes and no second event is written.
 * - `refused`: not a live `search_console` account of exactly `orgId`, or a reason outside the
 *   closed list. Nothing changes.
 */
export type NeedsReconnectOutcome = "marked" | "already_marked" | "refused";

/**
 * Marks a Search Console account whose stored grant Google refused (ADR-011b §2.3, §2.5; own
 * transaction). `orgId` is the action's org, from the job, never from a provider's answer.
 */
export async function markConnectorNeedsReconnect(
  db: Db,
  orgId: string,
  accountId: string,
  reason: ConnectorReconnectReason,
): Promise<NeedsReconnectOutcome> {
  const [r] = await withOrg(db, orgId, (tx) =>
    rowsOf<{ outcome: string }>(
      tx,
      sql`select mark_connector_needs_reconnect(${accountId}::uuid, ${reason}) as outcome`,
    ),
  );
  const outcome = r?.outcome;
  if (outcome === "marked" || outcome === "already_marked" || outcome === "refused") return outcome;
  throw new Error("mark_connector_needs_reconnect returned an unknown outcome");
}

export interface ConnectorSecretRead {
  readonly accountId: string;
  readonly orgId: string;
  readonly provider: ConnectorProvider;
  /** Where the credential may be sent when the provider has a per-customer host; else null. */
  readonly host: string | null;
  readonly sealed: SealedSecret;
  /** Shopify only: the read handles granted at connect; null or empty means no scope. */
  readonly readScopes: readonly ShopifyReadScope[] | null;
  /** HubSpot and Mailchimp only: the provider's account id stored at connect. */
  readonly providerAccountId: string | null;
  /** Airtable and Mailchimp only: a read must name one of these, else `account_mismatch`. */
  readonly allowedObjectIds: readonly string[] | null;
}

/**
 * The sealed secret of the session's org's live account at `provider`, or null (nothing
 * connected, or revoked). For the worker's read port only; `tx` is inside `withOrg`.
 * An org has one account per Search Console site: for `search_console`, `host` (the canonical
 * site URL of the action) selects it, and without it the answer is null. Every other provider
 * ignores `host`. An account marked `needs_reconnect` has no answer either.
 */
export async function connectorSecretFor(
  tx: Db,
  provider: ConnectorProvider,
  host: string | null = null,
): Promise<ConnectorSecretRead | null> {
  const [r] = await rowsOf<{
    account_id: string;
    org_id: string;
    provider: string;
    host: string | null;
    key_id: string;
    nonce: Uint8Array;
    ciphertext: Uint8Array;
    read_scopes: string[] | null;
    provider_account_id: string | null;
    allowed_object_ids: string[] | null;
  }>(tx, sql`select * from connector_secret_for(${provider}, ${host})`);
  if (r === undefined) return null;
  return {
    accountId: r.account_id,
    orgId: r.org_id,
    provider: r.provider as ConnectorProvider,
    host: r.host,
    sealed: { keyId: r.key_id, nonce: r.nonce, ciphertext: r.ciphertext },
    readScopes: r.read_scopes as ShopifyReadScope[] | null,
    providerAccountId: r.provider_account_id,
    allowedObjectIds: r.allowed_object_ids,
  };
}

/** A check as the verifier is about to store it (the fields this file reads and rewrites). */
interface ConnectorCheck {
  readonly check: string;
  readonly result: "pass" | "fail" | "unknown";
  readonly evidence: Record<string, unknown>;
}

/**
 * Spec §4a.3, before the rows are stored: a `connector_read` pass whose provider object already
 * verified ANOTHER action of the org becomes `fail` with `verdict: mismatch`,
 * `failed: object_reused`. A transaction lock on the key makes two verifiers of one object
 * take turns, so the second one sees the first one's key; the trigger of 0059 is the last net.
 *
 * Since 0106 the verifier's write applies this rule inside `record_verification` (ADR-015 §2.1),
 * with the same lock key; this function is the same look for a caller that only asks. An undo's
 * key is `<object_id>#undo` (ADR-020 §3.2, 0148), as in both of those.
 */
export async function settleConnectorObjects<C extends ConnectorCheck>(
  tx: Db,
  orgId: string,
  actionId: string,
  checks: readonly C[],
): Promise<C[]> {
  const out: C[] = [];
  const [row] = await tx
    .select({ undoes: actions.undoesActionId })
    .from(actions)
    .where(and(eq(actions.orgId, orgId), eq(actions.id, actionId)));
  const suffix = row?.undoes == null ? "" : "#undo";
  for (const c of checks) {
    const { provider, object_id: objectId } = c.evidence;
    if (
      c.check !== "connector_read" ||
      c.result !== "pass" ||
      typeof provider !== "string" ||
      typeof objectId !== "string"
    ) {
      out.push(c);
      continue;
    }
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`connector:${orgId}:${provider}:${objectId}${suffix}`}, 0))`,
    );
    const [held] = await tx
      .select({ actionId: connectorEvidenceKeys.actionId })
      .from(connectorEvidenceKeys)
      .where(
        and(
          eq(connectorEvidenceKeys.orgId, orgId),
          eq(connectorEvidenceKeys.provider, provider),
          eq(connectorEvidenceKeys.objectId, `${objectId}${suffix}`),
        ),
      );
    out.push(
      held === undefined || held.actionId === actionId
        ? c
        : {
            ...c,
            result: "fail",
            evidence: { ...c.evidence, verdict: "mismatch", failed: "object_reused" },
          },
    );
  }
  return out;
}

/** The connector types whose provider host is the customer's own, and the payload key naming it. */
const PER_CUSTOMER_HOST: Record<string, { provider: ConnectorProvider; key: string }> = {
  "shopify.refund_order": { provider: "shopify", key: "shop" },
  // F1c (issue #1046): the same shop, the same refusal. Search Console has no entry: an org has
  // one account per site and the read picks it by the payload's site, or sends nothing.
  "shopify.publish_product": { provider: "shopify", key: "shop" },
  "shopify.publish_article": { provider: "shopify", key: "shop" },
};

/**
 * The WooCommerce types: `store` selects the account (one per store host, 0142). Kept by hand: a new
 * `woocommerce.*` adapter adds its type here, or its named `account` is not checked at propose.
 */
const WOOCOMMERCE_TYPES: readonly string[] = [
  "woocommerce.refund_order",
  "woocommerce.create_product",
];

/**
 * Spec §5, at propose: the host a credential would be sent to comes from the org's account row,
 * never from the payload. True when `type` has a per-customer host, the org has a live account
 * for it, and the payload names another host. With no account nothing is ever sent, and the read
 * ends `no_credential`. `tx` is inside `withOrg(orgId)`.
 *
 * Two more rules, each from its type's spec; the worker checks each again before its read:
 * - `mailchimp.create_campaign` (docs/connectors/mailchimp.md §1, D-m4): with a live account, the
 *   payload's `list_id` must be one of the audiences stored at connect, and an `account` it names
 *   must be that account. With no live account, a named `account` is refused (it names none of the
 *   org's) and an unnamed proposal passes: nothing can be sent, and the read ends `no_credential`.
 * - `woocommerce.*` (docs/connectors/woocommerce.md §1): the `store` selects the org's account, so
 *   an `account` the payload names must be the live account of that store.
 */
export async function connectorAccountMismatch(
  tx: Db,
  orgId: string,
  type: string,
  payload: unknown,
): Promise<boolean> {
  const p: Record<string, unknown> =
    typeof payload === "object" && payload !== null && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  const field = (key: string): unknown => (Object.hasOwn(p, key) ? p[key] : undefined);
  if (type === "mailchimp.create_campaign") {
    const account = await connectorAccountFor(tx, orgId, "mailchimp");
    const named = field("account");
    if (account === null) return named !== undefined;
    if (named !== undefined && named !== account.id) return true;
    const list = field("list_id");
    return typeof list !== "string" || !(account.allowedObjectIds ?? []).includes(list);
  }
  if (WOOCOMMERCE_TYPES.includes(type)) {
    const named = field("account");
    if (named === undefined) return false;
    const store = field("store");
    const account =
      typeof store === "string" ? await connectorAccountFor(tx, orgId, "woocommerce", store) : null;
    return account?.id !== named;
  }
  if (!Object.hasOwn(PER_CUSTOMER_HOST, type)) return false;
  const rule = PER_CUSTOMER_HOST[type];
  if (rule === undefined) return false;
  const account = await connectorAccountFor(tx, orgId, rule.provider);
  if (account === null) return false;
  return field(rule.key) !== account.host;
}
