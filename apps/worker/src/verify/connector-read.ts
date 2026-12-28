// The `connector_read` port (docs/debut/f1-connectors-spec.md §4, §4a, §5, §5a): one bounded,
// read-only request to the provider with the customer's own read-only credential. GET only, no
// redirect followed, at most 1 MiB, one deadline. The credential is found by the action's org
// and its live account row and goes only to the provider's fixed host, or for Shopify to the
// host of that row: never to a host a payload names. Nothing of the answer is kept but ids,
// statuses, amounts and times.
//
// Search Console alone makes one request more (ADR-011b §2.2): the stored refresh token is
// exchanged first, by one form `POST` to Google's token endpoint, a constant of this file.
import { withReadAccount } from "./read-account.js";
import { createHash } from "node:crypto";
import {
  type ConnectorPort,
  type ConnectorRead,
  type ConnectorReadError,
  type ConnectorReadRequest,
  type DiscordReadRequest,
  type NotionPropertyValue,
  type ReadSubject,
  type ShopifyContentStateReadParams,
  type TeamsReadRequest,
  DATA_CENTER,
  MAILCHIMP_ID,
  SLACK_TS,
  canonicalFeedpath,
  canonicalSearchConsoleSite,
  microsToMinor,
} from "@levyrail/connectors-verified";
import {
  type ConnectorKey,
  type ConnectorProvider,
  type Db,
  connectorAccountFor,
  connectorAccountObjects,
  connectorAccounts,
  connectorSecretFor,
  executionReports,
  executionTokens,
  verifications,
  markConnectorNeedsReconnect,
  openConnectorSecret,
  withOrg,
} from "@levyrail/db";
import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { type BoundedGetOptions, boundedGet, boundedPostForm } from "@levyrail/bounded-http";
import type { discordReader } from "./discord-read.js";
import type { GoogleConnectClient } from "./google-client.js";
import type { teamsReader } from "./teams-read.js";
import { readWooCommerce } from "./woocommerce-read.js";

export const CONNECTOR_READ_MAX_BYTES = 1024 * 1024;
const FIXED_HOST = {
  stripe: "api.stripe.com",
  notion: "api.notion.com",
  slack: "slack.com",
  webflow: "api.webflow.com",
  search_console: "searchconsole.googleapis.com",
};
/** Where a refresh token is exchanged (ADR-011b §2.2): no request, plan or answer changes it. */
const GOOGLE_TOKEN_HOST = "oauth2.googleapis.com";
const GOOGLE_TOKEN_PATH = "/token";
/** An access token as a header may carry it. */
const ACCESS_TOKEN = /^[!-~]{1,4096}$/;
/** A Webflow object id (F1b §2): 24 lower-case hex characters, never a path. */
const WEBFLOW_ID = /^[0-9a-f]{24}$/;
const SHOPIFY_API = "2025-01";
/**
 * Mailchimp (docs/connectors/mailchimp.md §4, §5 guard 1): the one read is a `GET` of one campaign
 * with these fixed fields, on `<data center>.api.mailchimp.com` built from the account row only.
 */
const MAILCHIMP_SUFFIX = ".api.mailchimp.com";
/** The data center of a Mailchimp account host, in the adapter's form, or null. */
const mailchimpDataCenter = (host: string | null): string | null => {
  if (host === null || !host.endsWith(MAILCHIMP_SUFFIX)) return null;
  const dc = host.slice(0, -MAILCHIMP_SUFFIX.length);
  return DATA_CENTER.test(dc) ? dc : null;
};
const MAILCHIMP_FIELDS = "id,status,create_time,settings.subject_line,recipients.list_id";
// From 2026-03-11 Notion no longer sends `archived`, which the page reads below require.
const NOTION_VERSION = "2022-06-28";

export interface ConnectorReadDeps {
  readonly db: Db;
  /** Null: no key is configured, so every read ends `no_credential`. */
  readonly key: ConnectorKey | null;
  readonly read: Omit<BoundedGetOptions, "allowedHosts" | "maxRedirects" | "maxBytes" | "headers">;
  /** Development and tests only: the TCP port of a local fake provider. */
  readonly devPort?: number;
  /** Google's connect app (ADR-011b §2.2). Absent: a Search Console read ends `no_credential`. */
  readonly google?: GoogleConnectClient | null;
  /**
   * The shared Discord verifier bot (ADR-029 §2.1), one reader per worker process so that its
   * budget is the process's. Absent: a Discord read ends `no_credential`.
   */
  readonly discord?: ReturnType<typeof discordReader> | null;
  /**
   * The shared Teams verifier app (ADR-030 §2.1), one reader per worker process so that its tokens
   * and budget are the process's. Absent: a Teams read ends `no_credential`.
   */
  readonly teams?: ReturnType<typeof teamsReader> | null;
  /** One outcome code per line, never a value (ADR-011b §2.3). Default: the worker's log. */
  readonly log?: (code: string) => void;
  /** The time of the read (F1c §4.5: a publication later than it is not live yet). */
  readonly now?: () => Date;
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };
const isObj = (v: Json | undefined): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: Json | undefined): string | null => (typeof v === "string" ? v : null);
/** A provider id as a string: a string, or a whole number (Shopify sends numbers). */
const idOf = (v: Json | undefined): string | null =>
  typeof v === "string" ? v : typeof v === "number" && Number.isSafeInteger(v) ? String(v) : null;
const iso = (v: Json | undefined): string | null => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

class Unavailable extends Error {
  constructor(readonly code: ConnectorReadError) {
    super(code);
  }
}
const SAFE_ID = /^[A-Za-z0-9_-]{1,255}$/;
/** A Shopify handle and a numeric id, as the F1c plan holds them; never a path or a query. */
const SHOPIFY_HANDLE = /^[a-z0-9](?:[a-z0-9-]{0,253}[a-z0-9])?$/;
const SHOPIFY_ID = /^[1-9][0-9]{0,19}$/;
/** A Slack channel id as the undo's plan holds it (the judge's form); never a path or a query. */
const SLACK_CHANNEL = /^[CGD][A-Z0-9]{8,20}$/;
/** A Notion id in its one form (dashed, lower case), or null. */
const notionId = (v: string | null): string | null => {
  const hex = v === null ? "" : v.toLowerCase().replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/.test(hex)) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
const safe = (id: string): string => {
  if (!SAFE_ID.test(id)) throw new Unavailable("read_failed");
  return id;
};

/** A decimal amount ("10.50") in the currency's minor unit, exactly; null when it is not one. */
function decimalToMinor(amount: string, currency: string): bigint | null {
  const m = /^([0-9]{1,12})(?:\.([0-9]{1,6}))?$/.exec(amount);
  if (m === null) return null;
  const micros = BigInt(m[1] ?? "0") * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
  if (micros === 0n) return 0n;
  const minor = microsToMinor(micros.toString(), currency);
  return minor === null ? null : BigInt(minor);
}

/**
 * The port of one verify or reconcile job of `orgId` (from the job row, never from a payload).
 */
export function connectorReadPort(deps: ConnectorReadDeps, orgId: string): ConnectorPort {
  const port = async (req: ConnectorReadRequest): Promise<ConnectorRead<unknown>> => {
    try {
      return await read(deps, orgId, req);
    } catch (e) {
      // Never the cause: an error text could hold a header.
      return { result: "unavailable", code: e instanceof Unavailable ? e.code : "read_failed" };
    }
  };
  return port as ConnectorPort;
}

/** What Levyrail's own records say about the subject of a read (`readFacts`). */
export interface ReadFacts {
  /** When the execution token was issued; a verification's `since` in its place. */
  readonly token: { readonly issuedAt: Date } | undefined;
  /** The object id the agent reported; a verification's `object_id`. */
  readonly reported: string | null;
  /**
   * A verification's account (ADR-032 §3.4): the read uses exactly it, and `null` is none.
   * Absent for an action, whose read keeps the org's account for the provider and host.
   */
  readonly pin?: string | null;
}

/**
 * What Levyrail's own records say about the subject of a read (ADR-032 §3.4). `tx` is inside
 * `withOrg(orgId)`; the org is the job's.
 * - An action: when its execution token was issued, and the object id the agent reported.
 * - A verification: its `since` in the token's place, its `object_id` as the reported id, and the
 *   account it was created with as the pin.
 * A subject that is not this org's, or a verification of another provider, finds nothing: `token`
 * is undefined, and the read ends `read_failed` with no call.
 */
export async function readFacts(
  tx: Db,
  orgId: string,
  provider: string,
  subject: ReadSubject,
): Promise<ReadFacts> {
  // Exactly one subject (ADR-032 §3.4): a request naming both is no read, as one naming neither.
  if (typeof subject.verification_id === "string" && typeof subject.action_id === "string")
    return { token: undefined, reported: null, pin: null };
  if (typeof subject.verification_id === "string") {
    const [v] = await tx
      .select({
        since: verifications.since,
        objectId: verifications.objectId,
        accountId: verifications.accountId,
      })
      .from(verifications)
      .where(
        and(
          eq(verifications.orgId, orgId),
          eq(verifications.id, subject.verification_id),
          eq(verifications.provider, provider),
        ),
      );
    if (v === undefined) return { token: undefined, reported: null, pin: null };
    return { token: { issuedAt: v.since }, reported: v.objectId, pin: v.accountId };
  }
  if (typeof subject.action_id !== "string") return { token: undefined, reported: null, pin: null };
  return actionFacts(tx, orgId, subject.action_id);
}

/**
 * A verification's read uses its own account and no other (ADR-032 §3.4): none pinned is
 * `no_credential`, another one `account_mismatch`; both before any call. An action's is unchanged.
 */
function checkPin(facts: ReadFacts, accountId: string | null): void {
  if (facts.pin === undefined) return;
  // No account pinned, or no live one found (revoked, not reconnected): one code for every provider.
  if (facts.pin === null || accountId === null) throw new Unavailable("no_credential");
  if (accountId !== facts.pin) throw new Unavailable("account_mismatch");
}

/**
 * What Levyrail's own records say about the action of a read: when its execution token was issued
 * and the object id the agent reported. `tx` is inside `withOrg(orgId)`; the org is the job's.
 */
async function actionFacts(tx: Db, orgId: string, actionId: string): Promise<ReadFacts> {
  const [token] = await tx
    .select({ issuedAt: executionTokens.issuedAt })
    .from(executionTokens)
    .where(and(eq(executionTokens.orgId, orgId), eq(executionTokens.actionId, actionId)));
  const [report] = await tx
    .select({ id: executionReports.externalActionId })
    .from(executionReports)
    .where(
      and(
        eq(executionReports.orgId, orgId),
        eq(executionReports.actionId, actionId),
        isNotNull(executionReports.externalActionId),
      ),
    )
    .orderBy(desc(executionReports.reportedAt))
    .limit(1);
  return { token, reported: report?.id ?? null };
}

/**
 * The Discord read (ADR-029 §2.2): no secret of the org's is involved, the bot is Levyrail's own.
 * The guild comes only from the org's live account row (`host`), read under the job's org, never
 * from the plan: a plan naming another guild finds no account, or one the reader refuses.
 */
async function readDiscord(
  deps: ConnectorReadDeps,
  orgId: string,
  req: DiscordReadRequest,
): Promise<ConnectorRead<unknown>> {
  const found = await withOrg(deps.db, orgId, async (tx) => ({
    ...(await readFacts(tx, orgId, "discord", req)),
    account: await connectorAccountFor(tx, orgId, "discord", req.params.guild_id),
  }));
  // No token: the action (or verification) is not one of this org that may be read.
  if (found.token === undefined) throw new Unavailable("read_failed");
  checkPin(found, found.account?.id ?? null);
  if (deps.discord === undefined || deps.discord === null) throw new Unavailable("no_credential");
  const host = found.account?.host ?? null;
  return withReadAccount(
    await deps.discord.read(req, {
      orgId,
      account: host === null ? null : { guildId: host },
      tokenIssuedAt: found.token.issuedAt.toISOString(),
      reported: found.reported,
    }),
    found.account?.id ?? null,
  );
}

/**
 * The Teams read (ADR-030 §2.2, §2.4): no secret of the org's is involved, the app is Levyrail's
 * own. The tenant and the team come only from the org's live binding: the live, unreleased team
 * row of this org, joined to its live account whose `host` is the tenant id, read under `withOrg`
 * for the job's org and never from the plan. A team that is not this org's finds no row, so the
 * reader ends `no_credential` with no request, and no answer tells another org's team from none.
 */
async function readTeams(
  deps: ConnectorReadDeps,
  orgId: string,
  req: TeamsReadRequest,
): Promise<ConnectorRead<unknown>> {
  const found = await withOrg(deps.db, orgId, async (tx) => {
    // Two live bindings of one team (the database allows the same team id under two tenants of one
    // org) is none: the read never picks one, as `connectorAccountForTeam` does not.
    const rows = await tx
      .select({ tenant: connectorAccountObjects.host, account: connectorAccounts.id })
      .from(connectorAccountObjects)
      .innerJoin(connectorAccounts, eq(connectorAccounts.id, connectorAccountObjects.accountId))
      .where(
        and(
          eq(connectorAccountObjects.orgId, orgId),
          eq(connectorAccountObjects.provider, "teams"),
          eq(connectorAccountObjects.objectId, req.params.team_id),
          isNull(connectorAccountObjects.releasedAt),
          eq(connectorAccounts.provider, "teams"),
          eq(connectorAccounts.orgId, orgId),
          isNull(connectorAccounts.revokedAt),
        ),
      )
      .limit(2);
    const bound = rows.length === 1 ? rows[0] : undefined;
    return {
      ...(await readFacts(tx, orgId, "teams", req)),
      tenant: bound?.tenant ?? null,
      boundAccount: bound?.account ?? null,
    };
  });
  // No token: the action (or verification) is not one of this org that may be read.
  if (found.token === undefined) throw new Unavailable("read_failed");
  checkPin(found, found.boundAccount);
  if (deps.teams === undefined || deps.teams === null) throw new Unavailable("no_credential");
  return withReadAccount(
    await deps.teams.read(req, {
      orgId,
      account:
        found.tenant === null ? null : { tenantId: found.tenant, teamIds: [req.params.team_id] },
      tokenIssuedAt: found.token.issuedAt.toISOString(),
      reported: found.reported,
    }),
    found.boundAccount,
  );
}

async function read(
  deps: ConnectorReadDeps,
  orgId: string,
  req: ConnectorReadRequest,
): Promise<ConnectorRead<unknown>> {
  if (req.provider === "discord") return readDiscord(deps, orgId, req);
  if (req.provider === "teams") return readTeams(deps, orgId, req);
  if (req.provider === "woocommerce") return readWooCommerce(deps, orgId, req, readFacts);
  const provider: ConnectorProvider = req.provider;
  // An org has one account per Search Console site. The plan's site must be the canonical form
  // already (ADR-011b §2.1a): another spelling is refused here, before anything is looked up.
  let site: string | null = null;
  if (req.provider === "search_console") {
    site = canonicalSearchConsoleSite(req.params.site.url);
    if (
      // A request that is not the type's (a plan from elsewhere) is refused, not narrowed away.
      (req.operation as string) !== "sitemap" ||
      site === null ||
      site !== req.params.site.url ||
      canonicalFeedpath(req.params.feedpath, site) !== req.params.feedpath
    )
      throw new Unavailable("read_failed");
  }
  const found = await withOrg(deps.db, orgId, async (tx) => ({
    ...(await readFacts(tx, orgId, provider, req)),
    secret: await connectorSecretFor(tx, provider, site),
  }));
  // No token: the action (or verification) is not one of this org that may be read.
  if (found.token === undefined) throw new Unavailable("read_failed");
  const account = found.secret;
  if (account === null || deps.key === null || account.orgId !== orgId)
    throw new Unavailable("no_credential");
  checkPin(found, account.accountId);
  const secret = openConnectorSecret(
    deps.key,
    { orgId, accountId: account.accountId, provider, host: account.host },
    account.sealed,
  );
  if (secret === null) throw new Unavailable("no_credential");

  // The host that receives the credential: fixed per provider, or the account row's (Shopify).
  let host: string;
  if (req.provider === "shopify") {
    if (account.host === null || req.params.shop !== account.host)
      throw new Unavailable("account_mismatch");
    // F1 §5c: each type reads with its own scope, as stored at connect. None stored is none
    // granted; the answer is given here, with no call.
    const byObject = req.operation === "content" || req.operation === "content_state";
    const kind: unknown = byObject ? req.params.kind : null;
    const need = !byObject
      ? "read_orders"
      : kind === "product"
        ? "read_products"
        : kind === "article"
          ? "read_content"
          : null;
    if (need === null) throw new Unavailable("read_failed");
    if (!(account.readScopes ?? []).includes(need)) throw new Unavailable("scope_missing");
    host = account.host;
  } else if (req.provider === "mailchimp") {
    // §5 guard 1: the data center comes from the account row, in its one form, never from the
    // plan, the payload or an answer.
    if (account.host === null || mailchimpDataCenter(account.host) === null)
      throw new Unavailable("read_failed");
    // §1, D-m4: the payload's audience is on the account's stored list, re-checked before the read;
    // a list removed meanwhile is `account_mismatch`, and nothing is sent.
    if (
      (req.operation as string) !== "campaign" ||
      !(account.allowedObjectIds ?? []).includes(req.params.list_id)
    )
      throw new Unavailable("account_mismatch");
    host = account.host;
  } else {
    // The account the function chose is the one of the plan's site, or nothing is sent.
    if (req.provider === "search_console" && account.host !== site)
      throw new Unavailable("account_mismatch");
    host = FIXED_HOST[req.provider];
  }

  const port = deps.devPort === undefined ? "" : `:${String(deps.devPort)}`;
  const get = async (
    path: string,
    headers: Record<string, string>,
    /** Which refusals mean the credential (revoked or rotated there); the rest are `read_failed`. */
    credentialRefused: (status: number) => boolean = (status) => status === 401 || status === 403,
    keepHeaders: readonly string[] = [],
  ): Promise<
    | { status: "ok"; body: Json; headers: Readonly<Record<string, string>> }
    | { status: "not_found" }
  > => {
    const origin = `https://${host}${port}`;
    const r = await boundedGet(
      `${origin}${path}`,
      {
        ...deps.read,
        allowedHosts: new Set([host]),
        maxRedirects: 0,
        maxBytes: CONNECTOR_READ_MAX_BYTES,
        headers,
        ...(keepHeaders.length === 0 ? {} : { keepHeaders }),
      },
      "application/json",
    );
    if (r.kind === "error") {
      if (r.error === "http_error" && r.status === 404) return { status: "not_found" };
      const down =
        r.error === "timeout" ||
        r.error === "transport" ||
        (r.error === "http_error" && r.status >= 500);
      if (down) throw new Unavailable("provider_unavailable");
      // The provider refused the key (revoked or rotated there): what a person can fix is the credential.
      const refused = r.error === "http_error" && credentialRefused(r.status);
      throw new Unavailable(refused ? "no_credential" : "read_failed");
    }
    try {
      const body = JSON.parse(r.body.toString("utf8")) as Json;
      return { status: "ok", body, headers: r.headers ?? {} };
    } catch {
      throw new Unavailable("read_failed");
    }
  };
  const bearer = { authorization: `Bearer ${secret}` };
  const context = {
    token_issued_at: found.token.issuedAt.toISOString(),
    reported_object_id: found.reported,
  };
  const ok = (objects: unknown[], truncated: boolean): ConnectorRead<unknown> =>
    withReadAccount({ result: "ok", context, objects, truncated }, account.accountId);
  const bodyOf = (r: Awaited<ReturnType<typeof get>>): Obj => {
    if (r.status !== "ok" || !isObj(r.body)) throw new Unavailable("read_failed");
    return r.body;
  };

  switch (req.provider) {
    case "stripe": {
      const { kind, id } = req.params.payment;
      const list = bodyOf(await get(`/v1/refunds?${kind}=${safe(id)}&limit=100`, bearer));
      if (!Array.isArray(list.data)) throw new Unavailable("read_failed");
      const objects = list.data.map(stripeRefund);
      const reported = found.reported;
      if (reported !== null && SAFE_ID.test(reported) && !objects.some((o) => o.id === reported)) {
        // The reported refund by id, so one of ANOTHER payment is seen as such (spec §4a).
        const one = await get(`/v1/refunds/${reported}`, bearer);
        if (one.status === "ok") objects.push(stripeRefund(one.body));
      }
      return ok(objects, list.has_more === true);
    }
    case "shopify": {
      if (req.operation === "content_state")
        return readShopifyState(req.params, host, (path, keep) =>
          get(path, { "x-shopify-access-token": secret }, undefined, keep),
        ).then(({ objects, truncated }) => ok(objects, truncated));
      if (req.operation === "content") {
        const { handle, blog_id: blog } = req.params;
        const article = req.params.kind === "article";
        if (!SHOPIFY_HANDLE.test(handle) || (article && (blog === null || !SHOPIFY_ID.test(blog))))
          throw new Unavailable("read_failed");
        // By handle, which is unique in a shop (and in a blog): two would be a broken answer,
        // and the judge says so. Only the fields the judge reads are asked for.
        const r = await get(
          article
            ? `/admin/api/${SHOPIFY_API}/blogs/${blog ?? ""}/articles.json?handle=${handle}&fields=id,handle,title,blog_id,published_at&limit=2`
            : `/admin/api/${SHOPIFY_API}/products.json?handle=${handle}&fields=id,handle,title,status,published_at&limit=2`,
          { "x-shopify-access-token": secret },
        );
        // A blog that is not this shop's.
        if (r.status === "not_found") return ok([], false);
        const list = bodyOf(r)[article ? "articles" : "products"];
        if (!Array.isArray(list)) throw new Unavailable("read_failed");
        const at = (deps.now ?? (() => new Date()))().getTime();
        return ok(
          list.map((x) => shopifyContent(x, article, at)),
          false,
        );
      }
      const id = req.params.order.id;
      if (!/^[0-9]{1,20}$/.test(id)) throw new Unavailable("read_failed");
      const r = await get(`/admin/api/${SHOPIFY_API}/orders/${id}/refunds.json?limit=250`, {
        "x-shopify-access-token": secret,
      });
      if (r.status === "not_found") return ok([], false);
      const list = bodyOf(r).refunds;
      if (!Array.isArray(list)) throw new Unavailable("read_failed");
      return ok(
        list.map((x) => shopifyRefund(x, req.params.currency)),
        list.length >= 250,
      );
    }
    case "notion": {
      if (req.operation === "created_page") {
        // The page the agent reported, and no other: without a usable id nothing is read.
        const reported = notionId(found.reported);
        if (reported === null) return ok([], false);
        const r = await get(`/v1/pages/${reported}`, {
          ...bearer,
          "notion-version": NOTION_VERSION,
        });
        if (r.status === "not_found") return ok([], false);
        const page = bodyOf(r);
        const id = notionId(str(page.id));
        const created = iso(page.created_time);
        const parent = isObj(page.parent) ? page.parent : {};
        const parentId = notionId(
          parent.type === "page_id"
            ? str(parent.page_id)
            : parent.type === "database_id"
              ? str(parent.database_id)
              : null,
        );
        const all = isObj(page.properties) ? page.properties : {};
        const titles = Object.values(all).filter((v) => isObj(v) && v.type === "title");
        const [title] = titles;
        if (
          id === null ||
          created === null ||
          parentId === null ||
          typeof page.archived !== "boolean" ||
          (page.in_trash !== undefined && typeof page.in_trash !== "boolean") ||
          titles.length !== 1 ||
          !isObj(title)
        )
          throw new Unavailable("read_failed");
        const properties: Record<string, NotionPropertyValue> = {};
        for (const name of Object.keys(req.params.properties)) {
          const v = Object.hasOwn(all, name) ? notionValue(all[name]) : null;
          if (v !== null) properties[name] = v;
        }
        return ok(
          [
            {
              id,
              parent: { kind: parent.type === "page_id" ? "page" : "database", id: parentId },
              created_time: created,
              archived: page.archived,
              in_trash: page.in_trash === true,
              title: plain(title.title),
              properties,
            },
          ],
          false,
        );
      }
      const r = await get(`/v1/pages/${safe(req.params.page.id)}`, {
        ...bearer,
        "notion-version": NOTION_VERSION,
      });
      if (r.status === "not_found") return ok([], false);
      const page = bodyOf(r);
      const id = str(page.id);
      const edited = iso(page.last_edited_time);
      const trashed = page.archived === true || page.in_trash === true;
      const live =
        page.archived === false && (page.in_trash === undefined || page.in_trash === false);
      const names = Object.keys(req.params.properties);
      const all = isObj(page.properties) ? page.properties : null;
      // A page that does not say its state, or shows no properties when some are asked for, proves
      // nothing (hard rule 6).
      if (
        id === null ||
        edited === null ||
        !(trashed || live) ||
        (all === null && names.length > 0)
      )
        throw new Unavailable("read_failed");
      const properties: Record<string, NotionPropertyValue> = {};
      // Only the properties the plan names: the rest of the page is never read into Levyrail.
      for (const name of names) {
        const v = all !== null && Object.hasOwn(all, name) ? notionValue(all[name]) : null;
        if (v !== null) properties[name] = v;
      }
      return ok(
        [
          {
            id,
            last_edited_time: edited,
            archived: trashed,
            properties,
          },
        ],
        false,
      );
    }
    case "slack": {
      if (req.operation === "message_at") {
        // ADR-020 §3.2: the newest message at or before the undo's `ts`, or none. An empty list
        // passes the judge, so only a plain `ok` list with no limit on the history is one.
        const { channel, ts } = req.params;
        if (!SLACK_CHANNEL.test(channel) || !SLACK_TS.test(ts))
          throw new Unavailable("read_failed");
        const body = bodyOf(
          await get(
            `/api/conversations.history?channel=${channel}&latest=${ts}&inclusive=true&limit=1`,
            bearer,
          ),
        );
        if (body.ok !== true || !Array.isArray(body.messages) || body.is_limited === true)
          throw new Unavailable("read_failed");
        // With `limit=1`, an empty list that says more exists contradicts itself, and more than one
        // message is not the read asked for: either is a broken answer, never an absence.
        const cursor = isObj(body.response_metadata)
          ? body.response_metadata.next_cursor
          : undefined;
        if (
          body.messages.length > 1 ||
          (body.messages.length === 0 &&
            (body.has_more === true || (typeof cursor === "string" && cursor !== "")))
        )
          throw new Unavailable("read_failed");
        const objects = body.messages.map((m) => {
          const at = isObj(m) ? str(m.ts) : null;
          if (!isObj(m) || at === null || !SLACK_TS.test(at)) throw new Unavailable("read_failed");
          // Its id, channel and `ts` only: never the text, user, files or thread.
          return { id: `${channel}:${at}`, channel, ts: at, tombstone: m.subtype === "tombstone" };
        });
        // `has_more` with `limit=1` says only that an older message exists: not a truncation.
        return ok(objects, false);
      }
      const channel = safe(req.params.channel);
      // From one second before the token, so a message of the token's own second is seen.
      const oldest = Math.floor(found.token.issuedAt.getTime() / 1000) - 1;
      const body = bodyOf(
        await get(
          `/api/conversations.history?channel=${channel}&oldest=${String(oldest)}&limit=200`,
          bearer,
        ),
      );
      if (body.ok !== true || !Array.isArray(body.messages)) throw new Unavailable("read_failed");
      const objects = body.messages.map((m) => {
        const ts = isObj(m) ? str(m.ts) : null;
        const t = ts === null ? null : /^([0-9]{1,12})\.([0-9]{6})$/.exec(ts);
        if (!isObj(m) || ts === null || t === null) throw new Unavailable("read_failed");
        const text = str(m.text) ?? "";
        return {
          id: `${channel}:${ts}`,
          channel,
          // The text is hashed here and discarded (spec §4b).
          text_sha256: createHash("sha256").update(text, "utf8").digest("hex"),
          posted_at: `${new Date(Number(t[1]) * 1000).toISOString().slice(0, 19)}.${t[2] ?? ""}Z`,
        };
      });
      return ok(objects, body.has_more === true);
    }
    case "search_console": {
      const google = deps.google ?? null;
      if (google === null) throw new Unavailable("no_credential");
      const log =
        deps.log ??
        ((code: string) => {
          console.log(`worker connector read: ${code}`);
        });
      // The one POST (ADR-011b §2.2, §2.3): never retried within a read.
      const answer = await boundedPostForm(
        `https://${GOOGLE_TOKEN_HOST}${port}${GOOGLE_TOKEN_PATH}`,
        {
          ...deps.read,
          allowedHosts: new Set([GOOGLE_TOKEN_HOST]),
          maxBytes: CONNECTOR_READ_MAX_BYTES,
        },
        new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: secret,
          client_id: google.clientId,
          client_secret: google.clientSecret,
        }),
      );
      if (answer.kind === "error") throw new Unavailable("provider_unavailable");
      let grant: Json;
      try {
        grant = JSON.parse(answer.body.toString("utf8")) as Json;
      } catch {
        throw new Unavailable("provider_unavailable");
      }
      if (!isObj(grant)) throw new Unavailable("provider_unavailable");
      if (answer.status === 400 && grant.error === "invalid_grant") {
        // Google refused the stored grant: only a person can connect again (§2.5).
        await markConnectorNeedsReconnect(deps.db, orgId, account.accountId, "invalid_grant");
        log("google_invalid_grant");
        throw new Unavailable("no_credential");
      }
      const access = str(grant.access_token);
      if (answer.status !== 200 || access === null || !ACCESS_TOKEN.test(access))
        throw new Unavailable("provider_unavailable");
      // §2.4: a rotated refresh token is not stored; the event is said, never the value.
      if (grant.refresh_token !== undefined) log("google_refresh_rotated");
      const enc = encodeURIComponent;
      const r = await get(
        `/webmasters/v3/sites/${enc(req.params.site.url)}/sitemaps/${enc(req.params.feedpath)}`,
        { authorization: `Bearer ${access}` },
      );
      if (r.status === "not_found") return ok([], false);
      const body = bodyOf(r);
      const path = str(body.path);
      // Absent reads as not pending; the judge still needs a download after the submission.
      const pending = body.isPending === undefined ? false : body.isPending;
      if (path === null || typeof pending !== "boolean") throw new Unavailable("read_failed");
      // Google's int64 counts as text; anything else is left for the judge to call malformed.
      const count = (v: Json | undefined): string => str(v) ?? idOf(v) ?? "";
      return ok(
        [
          {
            path,
            last_submitted: str(body.lastSubmitted),
            last_downloaded: str(body.lastDownloaded),
            is_pending: pending,
            errors: count(body.errors),
            warnings: count(body.warnings),
          },
        ],
        false,
      );
    }
    case "mailchimp": {
      const dataCenter = mailchimpDataCenter(host);
      if (dataCenter === null) throw new Unavailable("read_failed");
      const id = found.reported;
      // §4.1: no reported id, or one of another form (`../` included): no URL is built, nothing
      // is sent, and the judge says `reported_missing` or `malformed`.
      if (id === null || !MAILCHIMP_ID.test(id)) return ok([], false);
      // A pasted API key (D-m1) goes as HTTP Basic, any user name. Only a `401` is the key
      // (Mailchimp's "API Key Invalid" / "API Key Missing"); a `403` is another refusal (§4).
      const basic = {
        authorization: `Basic ${Buffer.from(`levyrail:${secret}`, "utf8").toString("base64")}`,
      };
      const r = await get(
        `/3.0/campaigns/${id}?fields=${MAILCHIMP_FIELDS}`,
        basic,
        (status) => status === 401,
      );
      // §4.1: a deleted campaign, or one of another Mailchimp account, is not found.
      if (r.status === "not_found") return ok([], false);
      const body = bodyOf(r);
      const settings = isObj(body.settings) ? body.settings : {};
      const recipients = isObj(body.recipients) ? body.recipients : {};
      const listId = str(recipients.list_id);
      // Only the five fields the checks use. A missing one stays empty, so the judge calls the
      // answer `malformed` (§4.1); no audience on the campaign is null, `wrong_parent` (§4.2).
      return ok(
        [
          {
            id: str(body.id) ?? "",
            data_center: dataCenter,
            status: (str(body.status) ?? "").toLowerCase(),
            create_time: str(body.create_time) ?? "",
            subject_line: str(settings.subject_line),
            list_id: listId === "" ? null : listId,
          },
        ],
        false,
      );
    }
    case "webflow": {
      const collection = req.params.collection.id;
      const item = req.params.item.id;
      if (!WEBFLOW_ID.test(collection) || !WEBFLOW_ID.test(item))
        throw new Unavailable("read_failed");
      // The LIVE item only (F1b §3.1): a staged edit that was never published is not read.
      const r = await get(`/v2/collections/${collection}/items/${item}/live`, bearer);
      if (r.status === "not_found") return ok([], false);
      const body = bodyOf(r);
      const id = str(body.id);
      if (id === null || typeof body.isDraft !== "boolean" || typeof body.isArchived !== "boolean")
        throw new Unavailable("read_failed");
      const published = body.lastPublished ?? null;
      // A time that is there must be a time; never published is null.
      if (published !== null && iso(published) === null) throw new Unavailable("read_failed");
      const all = isObj(body.fieldData) ? body.fieldData : {};
      const fields: Record<string, NotionPropertyValue> = {};
      // Only the fields the plan names: the rest of the item is never read into Levyrail.
      for (const name of Object.keys(req.params.fields)) {
        const v = Object.hasOwn(all, name) ? webflowValue(all[name]) : null;
        if (v !== null) fields[name] = v;
      }
      return ok(
        [
          {
            id,
            last_published: str(published),
            is_draft: body.isDraft,
            is_archived: body.isArchived,
            fields,
          },
        ],
        false,
      );
    }
  }
}

/** A Webflow field as a plain kind (F1b §3.1): a string, a whole number or a boolean; else absent. */
function webflowValue(v: Json | undefined): NotionPropertyValue | null {
  if (typeof v === "string") return { kind: "string", value: v };
  if (typeof v === "number" && Number.isSafeInteger(v)) return { kind: "number", value: String(v) };
  if (typeof v === "boolean") return { kind: "boolean", value: String(v) };
  return null;
}

function stripeRefund(v: Json) {
  if (!isObj(v)) throw new Unavailable("read_failed");
  const id = str(v.id);
  const currency = str(v.currency);
  const status = str(v.status);
  const { amount, created } = v;
  if (
    id === null || currency === null || status === null ||
    typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0 ||
    typeof created !== "number" || !Number.isSafeInteger(created)
  ) throw new Unavailable("read_failed"); // prettier-ignore
  return {
    id,
    payment_intent: str(v.payment_intent),
    charge: str(v.charge),
    amount_minor: String(amount),
    currency: currency.toUpperCase(),
    status,
    created_at: new Date(created * 1000).toISOString(),
  };
}

/** At most this many pages of `unpublished` events; a longer list is `truncated` (A2: `unknown`). */
export const SHOPIFY_EVENT_PAGES = 10;
const SHOPIFY_EVENT_FIELDS = "id,subject_id,subject_type,verb,created_at";
/** A `page_info` cursor as Shopify writes it; never a path or another query. */
const PAGE_INFO = /^[A-Za-z0-9_-]{1,1024}$/;

/**
 * The `page_info` of a `Link` header's `rel="next"` entry, or null when the header names no next
 * page. Each `<url>; params` entry is read from the whole header (a URL may hold commas); `rel` is a
 * case-insensitive list of tokens. Only the cursor is taken: the next URL must be `https` on the
 * account's shop and our own path, or the answer is broken. A header that mentions `next` without
 * one usable entry is broken too, never the end of the list (A2).
 */
function nextPageInfo(link: string | undefined, path: string, host: string): string | null {
  if (link === undefined) return null;
  let next: string | null = null;
  for (const m of link.matchAll(/<([^>]*)>((?:\s*;[^;,<]*)*)/g)) {
    const rel = /;\s*rel\s*=\s*(?:"([^"]*)"|([^\s;,"]+))/i.exec(m[2] ?? "");
    const tokens = (rel?.[1] ?? rel?.[2] ?? "").toLowerCase().split(/\s+/);
    if (!tokens.includes("next")) continue;
    if (next !== null) throw new Unavailable("read_failed");
    next = m[1] ?? "";
  }
  if (next === null) {
    if (/next/i.test(link)) throw new Unavailable("read_failed");
    return null;
  }
  let url: URL;
  try {
    url = new URL(next);
  } catch {
    throw new Unavailable("read_failed");
  }
  const info = url.searchParams.get("page_info");
  if (
    url.protocol !== "https:" ||
    url.hostname !== host ||
    url.pathname !== path ||
    info === null ||
    !PAGE_INFO.test(info)
  )
    throw new Unavailable("read_failed");
  return info;
}

type StateGet = (
  path: string,
  keep?: readonly string[],
) => Promise<
  { status: "ok"; body: Json; headers: Readonly<Record<string, string>> } | { status: "not_found" }
>;

/**
 * ADR-020 §3.2, amendment A2: a Shopify product or article read **by id** for an undo, and the time
 * of its latest `unpublished` event. The object's own fields only (id, status or blog, publication
 * time, as Shopify gives it: a future time is not made null here). The events are listed with
 * `verb=unpublished`, no lower time bound, and the `Link` header followed to the end; more than
 * `SHOPIFY_EVENT_PAGES` pages, or a full page with no next link, is `truncated`, never "no event". An article's events are the shop's
 * `Article` events, matched to this article by `subject_id`. A `404` of the object is no object; of
 * its events, a broken answer.
 */
async function readShopifyState(
  p: ShopifyContentStateReadParams,
  host: string,
  get: StateGet,
): Promise<{ objects: unknown[]; truncated: boolean }> {
  const article = p.kind === "article";
  if (
    !SHOPIFY_ID.test(p.id) ||
    (article ? p.blog_id === null || !SHOPIFY_ID.test(p.blog_id) : p.blog_id !== null)
  )
    throw new Unavailable("read_failed");
  const base = `/admin/api/${SHOPIFY_API}`;
  const one = await get(
    article
      ? `${base}/blogs/${p.blog_id ?? ""}/articles/${p.id}.json?fields=id,blog_id,published_at`
      : `${base}/products/${p.id}.json?fields=id,status,published_at`,
  );
  if (one.status === "not_found") return { objects: [], truncated: false };
  const body = isObj(one.body) ? one.body[article ? "article" : "product"] : undefined;
  if (body === undefined || !isObj(body)) throw new Unavailable("read_failed");
  const id = idOf(body.id);
  const blog = article ? idOf(body.blog_id) : null;
  const status = article ? null : str(body.status);
  const raw = body.published_at ?? null;
  const published = raw === null ? null : iso(raw);
  if (
    id === null ||
    !SHOPIFY_ID.test(id) ||
    (article ? blog === null || !SHOPIFY_ID.test(blog) : status === null) ||
    (raw !== null && published === null)
  )
    throw new Unavailable("read_failed");

  const eventsPath = article ? `${base}/events.json` : `${base}/products/${p.id}/events.json`;
  const first = article
    ? `filter=Article&verb=unpublished&limit=250&fields=${SHOPIFY_EVENT_FIELDS}`
    : `verb=unpublished&limit=250&fields=${SHOPIFY_EVENT_FIELDS}`;
  let latest: number | null = null;
  let query: string | null = first;
  let pages = 0;
  while (query !== null) {
    if (pages === SHOPIFY_EVENT_PAGES) return { objects: [state()], truncated: true };
    pages += 1;
    const r = await get(`${eventsPath}?${query}`, ["link"]);
    if (r.status === "not_found" || !isObj(r.body) || !Array.isArray(r.body.events))
      throw new Unavailable("read_failed");
    for (const e of r.body.events) {
      if (!isObj(e) || e.verb !== "unpublished") throw new Unavailable("read_failed");
      const subject = idOf(e.subject_id);
      const type = str(e.subject_type);
      const at = iso(e.created_at);
      if (subject === null || type === null || at === null) throw new Unavailable("read_failed");
      // The shop's list holds other articles, skipped; anything else is a broken answer (a
      // product's own list holds only it, and the shop's list only `Article` events).
      if (article && subject !== p.id && type === "Article") continue;
      if (subject !== p.id || type !== (article ? "Article" : "Product"))
        throw new Unavailable("read_failed");
      const t = Date.parse(at);
      if (latest === null || t > latest) latest = t;
    }
    const info = nextPageInfo(r.headers.link, eventsPath, host);
    // A full page with no next link (a header Shopify sent twice is dropped by the reader) is not
    // known to be the end: `truncated`, never "no event".
    if (info === null && r.body.events.length >= 250)
      return { objects: [state()], truncated: true };
    query = info === null ? null : `limit=250&fields=${SHOPIFY_EVENT_FIELDS}&page_info=${info}`;
  }
  return { objects: [state()], truncated: false };

  function state() {
    return {
      id,
      blog_id: blog,
      status,
      published_at: published,
      unpublished_at: latest === null ? null : new Date(latest).toISOString(),
    };
  }
}

/** Spec (port.ts): the sum of the refund's `refund` transactions; `success` only if all succeeded. */
function shopifyRefund(v: Json, wanted: string) {
  if (!isObj(v)) throw new Unavailable("read_failed");
  const id = idOf(v.id);
  const order = idOf(v.order_id);
  const created = iso(v.created_at);
  if (id === null || order === null || created === null) throw new Unavailable("read_failed");
  const txs = (Array.isArray(v.transactions) ? v.transactions : []).filter(
    (t): t is Obj => isObj(t) && t.kind === "refund",
  );
  let sum = 0n;
  let status = "success";
  let currency: string | null = null;
  for (const t of txs) {
    const c = str(t.currency)?.toUpperCase() ?? null;
    const minor = c === null ? null : decimalToMinor(str(t.amount) ?? "", c);
    if (c === null || minor === null || (currency !== null && c !== currency))
      throw new Unavailable("read_failed");
    currency = c;
    sum += minor;
    const s = str(t.status) ?? "error";
    if (s !== "success" && status === "success") status = s;
  }
  return {
    id,
    order_id: order,
    amount_minor: sum.toString(),
    currency: currency ?? wanted,
    status,
    created_at: created,
  };
}

/**
 * A product or an article as F1c §4 reads it: no body, no image, no vendor. A publication time
 * later than the read is a scheduled one: given as null, it is not live yet.
 */
function shopifyContent(v: Json, article: boolean, at: number) {
  if (!isObj(v)) throw new Unavailable("read_failed");
  const id = idOf(v.id);
  const handle = str(v.handle);
  const title = str(v.title);
  const blog = article ? idOf(v.blog_id) : null;
  const status = article ? null : str(v.status);
  const raw = v.published_at ?? null;
  const published = raw === null ? null : iso(raw);
  if (
    id === null ||
    handle === null ||
    title === null ||
    (article ? blog === null : status === null) ||
    (raw !== null && published === null)
  )
    throw new Unavailable("read_failed");
  return {
    id,
    handle,
    title,
    status,
    blog_id: blog,
    published_at: published !== null && Date.parse(published) > at ? null : published,
  };
}

const plain = (v: Json | undefined): string =>
  (Array.isArray(v) ? v : []).map((x) => (isObj(x) ? (str(x.plain_text) ?? "") : "")).join("");

/** One Notion property as a kind and a string; null for a kind the connector does not compare. */
function notionValue(v: Json | undefined): NotionPropertyValue | null {
  if (!isObj(v)) return null;
  const text = (s: string | null): NotionPropertyValue | null =>
    s === null ? null : { kind: "string", value: s };
  switch (v.type) {
    case "title":
      return text(plain(v.title));
    case "rich_text":
      return text(plain(v.rich_text));
    case "number":
      return typeof v.number === "number" && Number.isSafeInteger(v.number)
        ? { kind: "number", value: String(v.number) }
        : null;
    case "checkbox":
      return typeof v.checkbox === "boolean"
        ? { kind: "boolean", value: String(v.checkbox) }
        : null;
    case "select":
      return text(isObj(v.select) ? str(v.select.name) : null);
    case "status":
      return text(isObj(v.status) ? str(v.status.name) : null);
    case "url":
      return text(str(v.url));
    case "email":
      return text(str(v.email));
    case "phone_number":
      return text(str(v.phone_number));
    case "date":
      return text(isObj(v.date) ? str(v.date.start) : null);
    default:
      return null;
  }
}
