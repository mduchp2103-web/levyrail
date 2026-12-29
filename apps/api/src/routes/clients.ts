// The clients of an agency account (ADR-005 §12, ADR-005a §8; spec docs/debut/f3b-f5-db-interfaces-spec.md
// Part A): `GET /v1/clients`, `POST /v1/clients { name }`, `POST /v1/session/client { client_id }`.
// Session only, CSRF on every method (the list names tenants). The session stays bound to one org:
// a person changes client by **replacing** the session (new id, new secret, new CSRF token, new
// tag, the old `expires_at`). The tenant is still only the session (hard rule 2): the switch takes
// a client id from the body, but the store accepts only one the session's credential already
// allows, and answers one `not_found` for a foreign, a not-allowed and an unknown id alike.
// The store is a port: its database side is C1's (`packages/db/src/api/clients.ts`, migration 0089).
import {
  PROBLEM_CONTENT_TYPE,
  jcsSha256,
  normalizeText,
  parseIdempotencyKey,
  problem,
} from "@levyrail/contracts";
import {
  ClientList,
  CreateClientRequest,
  CreatedClient,
  SwitchClientRequest,
  SwitchClientResponse,
} from "@levyrail/contracts/api";
import { resolveSession } from "@levyrail/db";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Env } from "../auth.js";
import {
  createCounter,
  nodeSocketAddress,
  positiveInt,
  rateLimitHeaders,
  refusal,
  tooMany,
  ipSubjectHash,
} from "../auth/rate-limit.js";
import {
  accountLocked,
  answerNamesSession,
  newSessionHeaders,
  readSessionView,
  unauthorized,
} from "../auth/session.js";
import { signInAgain } from "../auth/second-step/shared.js";
import { csrfToken, newSessionSecret } from "../auth/session-cookie.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { checkBody, readBounded } from "./actions.js";
import { requireRole } from "../auth/member-role.js";
import { type ActiveSession, signedInPerson } from "./person-session.js";
import { requestClientIp } from "../auth/request-address.js";

/** A client the session may choose, as the store lists it (spec A.4). */
export interface SessionClient {
  readonly orgId: string;
  readonly name: string;
  readonly current: boolean;
}

/** The credential every store call takes: the session, never a person or an org (ADR-005a §8 item 1). */
export interface SessionCredential {
  readonly sessionId: string;
  readonly secretHash: string;
}

/** What the routes need of the database (spec A.4; C1 implements it over migration 0089). */
export interface ClientsStore {
  /** The allowed clients, ordered by name then id. Creates nothing (app pool). */
  list(s: SessionCredential): Promise<readonly SessionClient[] | "invalid_session" | "locked">;
  /**
   * Revoke the session, create the next one in the chosen client with the **old** `expires_at`,
   * append `session_client_switched`, in one transaction (auth pool). One lookup of the allowed
   * target: a foreign, a not-allowed and an unknown id are the same `not_found`.
   */
  switch(
    s: SessionCredential & {
      readonly clientOrgId: string;
      readonly newSecretHash: string;
      readonly ipHmac: string;
    },
  ): Promise<
    | { kind: "switched"; sessionId: string; orgId: string; expiresAt: Date }
    | { kind: "not_found" }
    | { kind: "invalid_session" }
    /** The account requires the second step and this session never passed it; nothing is written. */
    | { kind: "sign_in_again" }
    | { kind: "locked" }
  >;
  /**
   * Provision a client org of the session's account as sign-up does, and append `client_added`,
   * in one transaction (auth pool), counting the account's clients under a lock on the account
   * org. The idempotency lives in the function: `idempotencyKey` is scoped to the account org and
   * the route (ADR-005 §12 item 9), so the same key after a switch is a replay. The same key and
   * `fingerprint` is `replayed` (the first answer's id and name, nothing written), answered before
   * the limit; another fingerprint is `idempotency_conflict`; a locked account is `locked`, a
   * replay too. The budget is the server's configuration, never the body.
   */
  add(
    s: SessionCredential & {
      readonly name: string;
      readonly maxClients: number;
      readonly budgetCurrency: string;
      readonly budgetLimitMicros: bigint;
      readonly idempotencyKey: string;
      readonly fingerprint: string;
    },
  ): Promise<
    | { kind: "added"; orgId: string }
    | { kind: "replayed"; orgId: string; name: string }
    | { kind: "idempotency_conflict" }
    | { kind: "limit_reached" }
    | { kind: "not_account_holder" }
    | { kind: "invalid_session" }
    | { kind: "locked" }
  >;
}

const HOUR = 3600;
const MAX_BODY = 4 * 1024;
const NO_STORE = { "Cache-Control": "no-store" };
/** The currency of a client's budget: the one sign-up gives the sample workspace. */
const BUDGET_CURRENCY = "USD";

/** An answer checked against its contract: a mismatch is an error, never a wrong body. */
function json<T>(
  schema: z.ZodType<T>,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const out = schema.safeParse(body);
  if (!out.success) throw new Error("a client answer does not match its contract");
  return new Response(JSON.stringify(out.data), {
    status,
    headers: { "Content-Type": "application/json", ...NO_STORE, ...headers },
  });
}

const credentialOf = (s: ActiveSession): SessionCredential => ({
  sessionId: s.sessionId,
  secretHash: s.secretHash,
});

/** A small closed JSON body, or the `400` that refuses it. */
async function readBody<T>(c: Context<Env>, schema: z.ZodType<T>): Promise<T | Response> {
  const tooLarge = () => problemResponse(c, "validation_failed", { detail: "body too large" });
  if (Number(c.req.header("Content-Length") ?? "0") > MAX_BODY) return tooLarge();
  const raw = await readBounded(c.req.raw, MAX_BODY);
  if (raw === null) return tooLarge();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return problemResponse(c, "validation_failed", { detail: "body is not JSON" });
  }
  return checkBody(schema, parsed);
}

export function registerClientRoutes(app: Hono<Env>, deps: ApiDeps, store: ClientsStore): void {
  const session = deps.session;
  const limits = deps.rateLimit;
  // The switch seals a cookie and hashes the client address; without either it cannot be done.
  if (session === undefined)
    throw new RangeError("the client routes need the session secret (LEVYRAIL_SESSION_SECRET)");
  if (limits === undefined)
    throw new RangeError("the client routes need the rate-limit settings (LEVYRAIL_IP_HASH_KEY)");
  const maxClients = positiveInt("maxClients", deps.maxClients ?? 3);
  // A client gets the budget sign-up gives its sample workspace (ADR-005 §12 items 9, 10).
  const verify = deps.auth === undefined || "disabled" in deps.auth ? undefined : deps.auth.verify;
  if (verify === undefined)
    throw new RangeError("the client routes need the sign-up budget (LEVYRAIL_FREE_BUDGET_MICROS)");
  const budgetLimitMicros = verify.freeBudgetMicros;
  const clock = limits.clock ?? (() => new Date());
  const hops = positiveInt("trustedProxyHops", limits.trustedProxyHops ?? 0, 0);
  const socketAddress = limits.socketAddress ?? nodeSocketAddress;
  // One bucket per person for the switch and the add (ADR-005 §12 item 11): each writes rows.
  const countClients = createCounter(deps.db, {
    windowSeconds: HOUR,
    max: positiveInt("clientsPerHour", deps.clientsPerHour ?? 30),
    budgetMs: positiveInt("hitTimeoutMs", limits.hitTimeoutMs ?? 2_000),
    clock,
  });
  /** The per-person bucket: the headers that name it, or the refusal (429; 503 fail closed). */
  const clientsLimit = async (
    s: ActiveSession,
  ): Promise<{ headers: Record<string, string> } | Response> => {
    const hit = await countClients(`clients:${s.session.personId}`);
    if (hit === "error" || hit === "late") {
      deps.logger?.error(`rate limit: clients counter ${hit}`);
      return refusal("service_unavailable", { "Retry-After": "5" });
    }
    if (!hit.allowed) return tooMany(hit, clock(), HOUR);
    return { headers: rateLimitHeaders(hit, clock(), HOUR) };
  };

  app.get("/v1/clients", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    if (Object.keys(c.req.queries()).length > 0)
      return problemResponse(c, "validation_failed", { detail: "unknown query parameter" });
    const list = await store.list(credentialOf(state));
    if (list === "invalid_session") return unauthorized({ kind: "invalid" });
    if (list === "locked") return accountLocked();
    return json(ClientList, 200, {
      clients: list.map((k) => ({ id: k.orgId, name: k.name, current: k.current })),
    });
  });

  app.post("/v1/clients", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    // ADR-017 §2.2: adding a client org is the `owner`'s; after the per-session limit and before
    // the body (spec §6.3b: limits, scope, role, body). A viewer of one client must not open another
    // org under the account (C4-F1).
    const refused = requireRole(c, state.session.role, "owner");
    if (refused !== null) return refused;
    const body = await readBody(c, CreateClientRequest);
    if (body instanceof Response) return body;
    const idem = parseIdempotencyKey(c.req.header("Idempotency-Key"));
    if (!idem.ok)
      return problemResponse(c, idem.problem.code, {
        ...(idem.problem.errors === undefined ? {} : { errors: idem.problem.errors }),
      });
    const bucket = await clientsLimit(state);
    if (bucket instanceof Response) return bucket;
    // Stored as the page shows it: NFC (the contract allows no line break to repair).
    const name = normalizeText(body.name);
    const r = await store.add({
      ...credentialOf(state),
      name,
      maxClients,
      budgetCurrency: BUDGET_CURRENCY,
      budgetLimitMicros,
      // No idempotency row here: the database function keeps it, in the add's own transaction.
      idempotencyKey: idem.key,
      // The canonical body, as the other idempotent routes: the same key, another name → 409.
      fingerprint: jcsSha256({ name }),
    });
    switch (r.kind) {
      case "added":
        return json(CreatedClient, 201, { id: r.orgId, name }, bucket.headers);
      // A retry of the same add, also after a switch: the first answer, nothing written (§1.6).
      case "replayed":
        return json(CreatedClient, 200, { id: r.orgId, name: r.name }, bucket.headers);
      case "idempotency_conflict":
        return problemResponse(c, "idempotency_key_mismatch", {}, NO_STORE);
      case "limit_reached":
        return problemResponse(c, "client_limit_reached", {}, NO_STORE);
      // ADR-017 §2.5: the role is enough, holding the account is what is missing.
      case "not_account_holder":
        return problemResponse(c, "not_account_holder", {}, NO_STORE);
      case "invalid_session":
        return unauthorized({ kind: "invalid" });
      case "locked":
        return accountLocked();
    }
  });

  app.post("/v1/session/client", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    const body = await readBody(c, SwitchClientRequest);
    if (body instanceof Response) return body;
    const ip = requestClientIp(c, {
      source: limits.clientAddress,
      hops,
      socketAddress: socketAddress(c),
      logger: limits.logger,
    });
    if (ip === null) {
      deps.logger?.error("client switch: client address unavailable");
      return refusal("service_unavailable", { "Retry-After": "5" });
    }
    const bucket = await clientsLimit(state);
    if (bucket instanceof Response) return bucket;

    const { secret, secretHash: newSecretHash } = newSessionSecret();
    const r = await store.switch({
      ...credentialOf(state),
      clientOrgId: body.client_id,
      newSecretHash,
      ipHmac: ipSubjectHash(limits.ipHashKey, ip),
    });
    if (r.kind === "not_found") return problemResponse(c, "not_found", {}, NO_STORE);
    if (r.kind === "invalid_session") return unauthorized({ kind: "invalid" });
    if (r.kind === "sign_in_again") return signInAgain();
    if (r.kind === "locked") return accountLocked();

    // The switch has committed: the old cookie is dead and this answer is the only holder of the
    // new secret. Both cookies and the new tag go out whatever happens next (ADR-005 §12 item 5).
    answerNamesSession(c, session.sessionSecret, r.sessionId);
    const headers = newSessionHeaders(session.sessionSecret, {
      sessionId: r.sessionId,
      secret,
      expiresAt: r.expiresAt,
    });
    for (const [k, v] of Object.entries(bucket.headers)) headers.set(k, v);
    let view: Awaited<ReturnType<typeof readSessionView>> = null;
    try {
      const now = await resolveSession(deps.db, r.sessionId, newSecretHash);
      if (now?.active === true && now.orgId === r.orgId)
        view = await readSessionView(deps.db, {
          sessionId: r.sessionId,
          secretHash: newSecretHash,
          orgId: r.orgId,
          userId: now.userId,
        });
    } catch {
      // Never the error itself: its detail can hold the hashes.
      deps.logger?.error("client switch: reading the new session failed");
    }
    if (view === null) {
      // The page holds the new session and reads it with `GET /v1/session`.
      const p = problem("service_unavailable", { detail: "switched; read the session again" });
      headers.set("Content-Type", PROBLEM_CONTENT_TYPE);
      return new Response(JSON.stringify(p), { status: p.status, headers });
    }
    // The body of `GET /v1/session` for the new session plus its CSRF token (ADR-005 §12 item 3),
    // with the **old** session's expiry (item 4). A locked org never gets here (`locked` above).
    const out = SwitchClientResponse.safeParse({
      ...view,
      expires_at: r.expiresAt.toISOString(),
      locked: false,
      csrf_token: csrfToken(session.sessionSecret, r.sessionId),
    });
    if (!out.success) throw new Error("the switched session does not match its contract");
    return new Response(JSON.stringify(out.data), { status: 200, headers });
  });
}
