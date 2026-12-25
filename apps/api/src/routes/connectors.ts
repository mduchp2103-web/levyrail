// Connector accounts (docs/api-spec-v1.md §6.6a; docs/debut/f1-connectors-spec.md §5b): a person
// pastes a read-only key, Levyrail checks it with one bounded GET, seals it and stores the account.
// Session only, and every call needs the CSRF header. The org and the user come from the session,
// never from the request (hard rule 2). The secret lives in the request and in the sealed row: no
// answer, log line or error of this file holds it or a part of it.
import {
  type KeyCheckGet,
  type KeyCheckProvider,
  checkPastedKeyGrants,
} from "@levyrail/connectors-verified";
import {
  ConnectorAccount as ConnectorAccountBody,
  ConnectorAccountList,
  ConnectorAccountPublicLinks,
  CreateConnectorAccountRequest,
  RevokeConnectorAccountQuery,
  RevokedConnectorAccount,
} from "@levyrail/contracts/api";
import { type BoundedGetOptions, boundedGet } from "@levyrail/bounded-http";
import {
  ActionError,
  type ConnectorAccount,
  ConnectorAccountExists,
  ConnectorAccountInvalid,
  type ConnectorKey,
  connectConnectorAccount,
  connectorAccountFor,
  connectorAccountPublicLinks,
  connectorKeyFromEnv,
  listConnectorAccounts,
  rateLimitHit,
  revokeConnectorAccount,
  sealConnectorSecret,
  uuidv7,
  withOrg,
} from "@levyrail/db";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import { tooMany } from "../auth/rate-limit.js";
import type { ApiDeps } from "../deps.js";
import { requireRole } from "../auth/member-role.js";
import { problemResponse } from "../problems.js";
import { checkBody, notFound, readBounded } from "./actions.js";
import { signedInGate } from "./signed-in.js";

/** What the routes need beyond the session (spec §5b). */
export interface ConnectorRouteDeps {
  /** The sealing key; null: nothing can be connected (`503 service_unavailable`). */
  readonly key: ConnectorKey | null;
  /** The one bounded GET of the check. */
  readonly get: KeyCheckGet;
  readonly clock?: () => Date;
}

const MAX_BODY = 8 * 1024;
const CHECK_MAX_BYTES = 1024 * 1024;
/** The bucket of every connector POST, shared with the Mailchimp connect (spec §6.6g). */
export const CONNECTOR_POST_WINDOW_SECONDS = 3600;
export const CONNECTOR_POSTS_PER_ORG_PER_HOUR = 10;
export const connectorPostBucket = (orgId: string): string => `connector_post:${orgId}`;
const HOUR = CONNECTOR_POST_WINDOW_SECONDS;
const POSTS_PER_ORG_PER_HOUR = CONNECTOR_POSTS_PER_ORG_PER_HOUR;
const LIST_MAX = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The GET of the check with the reader the worker uses: this host and no other, no redirect,
 * 1 MiB, one deadline, public addresses only. The body is parsed only for a 200.
 */
export function boundedKeyCheckGet(
  read: Omit<BoundedGetOptions, "allowedHosts" | "maxRedirects" | "maxBytes" | "headers">,
): KeyCheckGet {
  return async (host, path, headers) => {
    const r = await boundedGet(
      `https://${host}${path}`,
      {
        ...read,
        allowedHosts: new Set([host]),
        maxRedirects: 0,
        maxBytes: CHECK_MAX_BYTES,
        headers,
      },
      "application/json",
    );
    if (r.kind === "error")
      return r.error === "http_error" ? { status: r.status, body: null } : "unavailable";
    let body: unknown = null;
    try {
      body = JSON.parse(r.body.toString("utf8"));
    } catch {
      // Not JSON: the check reads it as an answer that shows nothing.
    }
    return { status: r.status, body };
  };
}

/** From the environment: the worker's sealing key and the production reader. */
function defaultDeps(): ConnectorRouteDeps {
  return {
    key: connectorKeyFromEnv(),
    get: boundedKeyCheckGet({ devPrivateHosts: new Set() }),
  };
}

function body(a: ConnectorAccount): ConnectorAccountBody {
  const out = ConnectorAccountBody.safeParse({
    id: a.id,
    provider: a.provider,
    label: a.label,
    host: a.host,
    created_at: a.createdAt.toISOString(),
    revoked_at: a.revokedAt?.toISOString() ?? null,
  });
  // The answer must match its contract: a mismatch is an error, never a wrong body.
  if (!out.success) throw new Error("a connector account does not match its contract");
  return out.data;
}

/** One value per query field, or the array itself for a repeated one (which the schema refuses). */
const singleQuery = (q: Record<string, string[]>): Record<string, string | string[]> =>
  Object.fromEntries(Object.entries(q).map(([k, v]) => [k, v.length === 1 ? (v[0] ?? "") : v]));

export function registerConnectorRoutes(app: Hono<Env>, deps: ApiDeps): void {
  const connectors = deps.connectors ?? defaultDeps();
  const clock = connectors.clock ?? (() => new Date());

  const signedIn = signedInGate(deps);

  app.get("/v1/connectors/accounts", async (c) => {
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    if (Object.keys(c.req.queries()).length > 0)
      return problemResponse(c, "validation_failed", { detail: "unknown query parameter" });
    const { orgId } = state.session;
    const rows = await withOrg(deps.db, orgId, (tx) => listConnectorAccounts(tx, orgId));
    const out = ConnectorAccountList.safeParse({
      data: rows.slice(0, LIST_MAX).map(body),
      more: rows.length > LIST_MAX,
    });
    if (!out.success) throw new Error("the connector accounts do not match their contract");
    return c.json(out.data, 200);
  });

  app.post("/v1/connectors/accounts", async (c) => {
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    // ADR-017 §2.2: connecting an account needs `admin`. The role comes first, as in the Mailchimp
    // connect (§6.6g): a refused role is not counted, so a viewer cannot use up the org's ten
    // posts an hour, and no body, key or provider is touched.
    const refused = requireRole(c, state.session.role, "admin");
    if (refused !== null) return refused;
    const { orgId, userId } = state.session;
    // Counted before anything is read or asked, refused requests included: the route must not
    // be an oracle for testing stolen keys (spec §5b point 6). On the pool, outside a transaction.
    const hit = await rateLimitHit(
      deps.db,
      connectorPostBucket(orgId),
      HOUR,
      POSTS_PER_ORG_PER_HOUR,
    );
    if (!hit.allowed) return tooMany(hit, clock(), HOUR);

    const tooLarge = () => problemResponse(c, "validation_failed", { detail: "body too large" });
    if (Number(c.req.header("Content-Length") ?? "0") > MAX_BODY) return tooLarge();
    const text = await readBounded(c.req.raw, MAX_BODY);
    if (text === null) return tooLarge();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return problemResponse(c, "validation_failed", { detail: "body is not JSON" });
    }
    // The schema's messages name fields, never values: the secret is not echoed.
    const input = checkBody(CreateConnectorAccountRequest, json);
    if (input instanceof Response) return input;
    if (!input.read_only_confirmed)
      return problemResponse(c, "credential_can_write", {
        detail: "confirm that the key is read-only",
      });
    if (connectors.key === null)
      return problemResponse(c, "service_unavailable", {
        detail: "connecting an account is not configured",
      });
    const provider: KeyCheckProvider = input.provider;
    const host = input.host ?? null;
    // One live account per provider: said before the key is sent anywhere.
    const live = await withOrg(deps.db, orgId, (tx) => connectorAccountFor(tx, orgId, provider));
    if (live !== null) return problemResponse(c, "connector_exists");

    // The check, outside any transaction, before anything is stored (spec §5b point 2).
    const checked = await checkPastedKeyGrants(
      { provider, host, secret: input.secret },
      connectors.get,
    );
    if (checked.result === "can_write") return problemResponse(c, "credential_can_write");
    if (checked.result === "refused") return problemResponse(c, "credential_refused");
    if (checked.result === "unavailable") return problemResponse(c, "provider_unavailable");

    const id = uuidv7();
    const sealed = sealConnectorSecret(
      connectors.key,
      { orgId, accountId: id, provider, host },
      input.secret,
    );
    try {
      const account = await connectConnectorAccount(deps.db, orgId, {
        id,
        userId,
        provider,
        label: input.label,
        host,
        sealed,
        // F1 §5c option (a): the read handles the check saw, stored with the account; the worker
        // port answers `scope_missing` for a type whose scope is not among them.
        readScopes: provider === "shopify" ? checked.readScopes : null,
      });
      return c.json(body(account), 201);
    } catch (e) {
      // Two POSTs raced: the database keeps one live account per provider.
      if (e instanceof ConnectorAccountExists) return problemResponse(c, "connector_exists");
      if (e instanceof ConnectorAccountInvalid)
        return problemResponse(c, "validation_failed", { detail: "a value is refused" });
      throw e;
    }
  });

  app.delete("/v1/connectors/accounts/:id", async (c) => {
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    // ADR-017 §2.2: revoking an account needs `admin`, before the id is looked at.
    const refused = requireRole(c, state.session.role, "admin");
    if (refused !== null) return refused;
    // ADR-037 §2, spec §6.3b order: the role, then the query, then the account. A value other than
    // "true" or "false", a repeated field or another field is `400 validation_failed`.
    const query = RevokeConnectorAccountQuery.safeParse(singleQuery(c.req.queries()));
    if (!query.success)
      return problemResponse(c, "validation_failed", { detail: "unknown or invalid query" });
    const accountId = c.req.param("id");
    if (!UUID.test(accountId)) return notFound();
    const { orgId, userId } = state.session;
    try {
      const { withdrawn, ...account } = await revokeConnectorAccount(deps.db, orgId, {
        userId,
        accountId,
        withdrawLinks: query.data.withdraw_public_links === "true",
      });
      const out = RevokedConnectorAccount.safeParse({
        ...body(account),
        withdrawn_public_links: withdrawn,
      });
      if (!out.success) throw new Error("a revoked connector account does not match its contract");
      return c.json(out.data, 200);
    } catch (e) {
      // Another org's id and an id that does not exist are the same answer.
      if (e instanceof ActionError && e.code === "not_found") return notFound();
      throw e;
    }
  });

  app.get("/v1/connectors/accounts/:id/public-links", async (c) => {
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    // ADR-017 §2.2: the count is read by the role that revokes, before the id is looked at.
    const refused = requireRole(c, state.session.role, "admin");
    if (refused !== null) return refused;
    if (Object.keys(c.req.queries()).length > 0)
      return problemResponse(c, "validation_failed", { detail: "unknown query parameter" });
    const accountId = c.req.param("id");
    if (!UUID.test(accountId)) return notFound();
    const { orgId } = state.session;
    // Another org's account and an unknown id are the same generic 404, never a count of 0.
    const count = await withOrg(deps.db, orgId, async (tx) =>
      (await listConnectorAccounts(tx, orgId)).some((a) => a.id === accountId)
        ? connectorAccountPublicLinks(tx, accountId)
        : null,
    );
    if (count === null) return notFound();
    const out = ConnectorAccountPublicLinks.safeParse({ account_id: accountId, count });
    if (!out.success) throw new Error("the public link count does not match its contract");
    return c.json(out.data, 200, { "Cache-Control": "no-store" });
  });
}
