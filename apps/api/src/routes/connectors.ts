// Connector accounts (docs/api-spec-v1.md §6.6a; docs/debut/f1-connectors-spec.md §5b): a person
// pastes a read-only key, Levyrail checks it with one bounded GET, seals it and stores the account.
// Session only, and every call needs the CSRF header. The org and the user come from the session,
// never from the request (hard rule 2). The secret lives in the request and in the sealed row: no
// answer, log line or error of this file holds it or a part of it.
import {
  type KeyCheckGet,
  type KeyCheckProvider,
  checkPastedKey,
} from "@levyrail/connectors-verified";
import {
  ConnectorAccount as ConnectorAccountBody,
  ConnectorAccountList,
  CreateConnectorAccountRequest,
} from "@levyrail/contracts/api";
import { type BoundedGetOptions, boundedGet } from "@levyrail/bounded-http";
import {
  ActionError,
  ApiKeyError,
  type ConnectorAccount,
  ConnectorAccountExists,
  ConnectorAccountInvalid,
  type ConnectorKey,
  connectConnectorAccount,
  connectorAccountFor,
  connectorKeyFromEnv,
  listConnectorAccounts,
  rateLimitHit,
  revokeConnectorAccount,
  sealConnectorSecret,
  uuidv7,
  verifyApiKey,
  withOrg,
} from "@levyrail/db";
import type { Context, Hono } from "hono";
import type { Env } from "../auth.js";
import { tooMany } from "../auth/rate-limit.js";
import {
  type SessionState,
  accountLocked,
  ambiguousCredentials,
  csrfFailed,
  csrfOk,
  expectedSessionMismatch,
  readSession,
  sessionCookiePresent,
  sessionRequired,
  unauthorized,
} from "../auth/session.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { checkBody, notFound, readBounded } from "./actions.js";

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
const HOUR = 3600;
const POSTS_PER_ORG_PER_HOUR = 10;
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

type Active = Extract<SessionState, { kind: "active" }>;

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

export function registerConnectorRoutes(app: Hono<Env>, deps: ApiDeps): void {
  // Without the session dependency nobody can be signed in: the routes exist and refuse everyone.
  const sessions =
    deps.session === undefined ? null : { db: deps.db, sessionSecret: deps.session.sessionSecret };
  const connectors = deps.connectors ?? defaultDeps();
  const clock = connectors.clock ?? (() => new Date());

  /**
   * The session of the request, or the answer that refuses it. A key is never enough: an agent
   * key is `wrong_principal_kind`, a person's key `session_required` (§6.6a), and a key that is
   * not one is `401` like anywhere else. CSRF is asked of every method, the list too.
   */
  const signedIn = async (c: Context<Env>): Promise<Active | Response> => {
    const authorization = c.req.header("Authorization");
    if (authorization !== undefined) {
      if (sessions !== null && sessionCookiePresent(c)) return ambiguousCredentials();
      const m = /^Bearer (\S+)$/.exec(authorization);
      const bearer = () => problemResponse(c, "unauthorized", {}, { "WWW-Authenticate": "Bearer" });
      if (m?.[1] === undefined) return bearer();
      try {
        const key = await verifyApiKey(deps.db, m[1], deps.apiKey);
        if (key.locked !== undefined) return accountLocked();
        return key.userId === undefined
          ? problemResponse(c, "wrong_principal_kind", { detail: "needs a signed-in person" })
          : sessionRequired();
      } catch (e) {
        if (e instanceof ApiKeyError) return bearer();
        throw e;
      }
    }
    if (sessions === null) return unauthorized({ kind: "none" });
    const state = await readSession(sessions, c);
    if (state.kind !== "active") return unauthorized(state);
    const changed = expectedSessionMismatch(sessions, c, state.sessionId);
    if (changed !== null) return changed;
    return csrfOk(sessions, c, state.sessionId) ? state : csrfFailed();
  };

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
    const { orgId, userId } = state.session;
    // Counted before anything is read or asked, refused requests included: the route must not
    // be an oracle for testing stolen keys (spec §5b point 6). On the pool, outside a transaction.
    const hit = await rateLimitHit(
      deps.db,
      `connector_post:${orgId}`,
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
    const checked = await checkPastedKey({ provider, host, secret: input.secret }, connectors.get);
    if (checked === "can_write") return problemResponse(c, "credential_can_write");
    if (checked === "refused") return problemResponse(c, "credential_refused");
    if (checked === "unavailable") return problemResponse(c, "provider_unavailable");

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
    const accountId = c.req.param("id");
    if (!UUID.test(accountId)) return notFound();
    const { orgId, userId } = state.session;
    try {
      const account = await revokeConnectorAccount(deps.db, orgId, { userId, accountId });
      return c.json(body(account), 200);
    } catch (e) {
      // Another org's id and an id that does not exist are the same answer.
      if (e instanceof ActionError && e.code === "not_found") return notFound();
      throw e;
    }
  });
}
