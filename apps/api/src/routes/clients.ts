// The clients of an agency account (ADR-005 §12, ADR-005a §8; spec docs/debut/f3b-f5-db-interfaces-spec.md
// Part A): `GET /v1/clients`, `POST /v1/clients { name }`, `POST /v1/session/client { client_id }`.
// Session only, CSRF on every method (the list names tenants). The session stays bound to one org:
// a person changes client by **replacing** the session (new id, new secret, new CSRF token, new
// tag, the old `expires_at`). The tenant is still only the session (hard rule 2): the switch takes
// a client id from the body, but the store accepts only one the session's credential already
// allows, and answers one `not_found` for a foreign, a not-allowed and an unknown id alike.
// The store is a port: its database side is C1's (`packages/db/src/api/clients.ts`, migration 0089).
import {
  PROBLEM_BASE,
  PROBLEM_CONTENT_TYPE,
  normalizeText,
  parseIdempotencyKey,
  problem,
} from "@levyrail/contracts";
import { PutReportBrandingRequest, VerifyResponse } from "@levyrail/contracts/api";
import { resolveSession } from "@levyrail/db";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Env } from "../auth.js";
import { credentialLimit } from "../auth.js";
import { clientIp, keyedHash } from "../auth/identity.js";
import {
  createCounter,
  nodeSocketAddress,
  positiveInt,
  rateLimitHeaders,
  refusal,
  tooMany,
} from "../auth/rate-limit.js";
import {
  accountLocked,
  answerNamesSession,
  newSessionHeaders,
  readSessionView,
  unauthorized,
} from "../auth/session.js";
import { csrfToken, newSessionSecret } from "../auth/session-cookie.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { checkBody, readBounded } from "./actions.js";
import { type ActiveSession, signedInPerson } from "./person-session.js";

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
    | { kind: "locked" }
  >;
  /**
   * Provision a client org of the session's account as sign-up does, and append `client_added`,
   * in one transaction (auth pool), counting the account's clients under a lock on the account
   * org. `idempotencyKey` is scoped to the account org and the route (ADR-005 §12 item 9): the
   * same key with the same name is `replayed` (the first answer's id and name, nothing written),
   * with another name `key_mismatch`. The budget comes from the store's own configuration.
   */
  add(
    s: SessionCredential & {
      readonly name: string;
      readonly maxClients: number;
      readonly idempotencyKey: string;
    },
  ): Promise<
    | { kind: "added"; orgId: string }
    | { kind: "replayed"; orgId: string; name: string }
    | { kind: "key_mismatch" }
    | { kind: "limit_reached" }
    | { kind: "invalid_session" }
    | { kind: "locked" }
  >;
}

const HOUR = 3600;
const MAX_BODY = 4 * 1024;
const NO_STORE = { "Cache-Control": "no-store" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `name`: the checks of `display_name` (api-spec §4.12a: 1–80 characters, one line, NFC). */
const AddClientRequest = z.object({ name: PutReportBrandingRequest.shape.display_name }).strict();
/** A malformed id is `400` before the store: a uuid is not a secret (ADR-005 §12 item 6). */
const SwitchClientRequest = z
  .object({ client_id: z.string().regex(UUID, { message: "a lower-case uuid" }) })
  .strict();

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...NO_STORE, ...headers },
  });

/** `409 client_limit_reached` (ADR-005 §12 item 10); not yet in the shared problem table (C3). */
const clientLimitReached = () =>
  new Response(
    JSON.stringify({
      type: `${PROBLEM_BASE}client_limit_reached`,
      title: "The account has its maximum number of clients",
      status: 409,
      code: "client_limit_reached",
      retryable: false,
    }),
    { status: 409, headers: { "Content-Type": PROBLEM_CONTENT_TYPE, ...NO_STORE } },
  );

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
    const limited = await credentialLimit(deps, `session:${state.sessionId}`);
    if (limited !== null) return limited;
    if (Object.keys(c.req.queries()).length > 0)
      return problemResponse(c, "validation_failed", { detail: "unknown query parameter" });
    const list = await store.list(credentialOf(state));
    if (list === "invalid_session") return unauthorized({ kind: "invalid" });
    if (list === "locked") return accountLocked();
    return json(200, {
      clients: list.map((k) => ({ id: k.orgId, name: k.name, current: k.current })),
    });
  });

  app.post("/v1/clients", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    const limited = await credentialLimit(deps, `session:${state.sessionId}`);
    if (limited !== null) return limited;
    const body = await readBody(c, AddClientRequest);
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
      idempotencyKey: idem.key,
    });
    switch (r.kind) {
      case "added":
        return json(201, { id: r.orgId, name }, bucket.headers);
      // A retry of the same add, also after a switch: the first answer, nothing written (§1.6).
      case "replayed":
        return json(200, { id: r.orgId, name: r.name }, bucket.headers);
      case "key_mismatch":
        return problemResponse(c, "idempotency_key_mismatch", {}, NO_STORE);
      case "limit_reached":
        return clientLimitReached();
      case "invalid_session":
        return unauthorized({ kind: "invalid" });
      case "locked":
        return accountLocked();
    }
  });

  app.post("/v1/session/client", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    const limited = await credentialLimit(deps, `session:${state.sessionId}`);
    if (limited !== null) return limited;
    const body = await readBody(c, SwitchClientRequest);
    if (body instanceof Response) return body;
    const ip = clientIp(c.req.header("X-Forwarded-For"), socketAddress(c), hops);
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
      ipHmac: keyedHash(limits.ipHashKey, "ip", ip),
    });
    if (r.kind === "not_found") return problemResponse(c, "not_found", {}, NO_STORE);
    if (r.kind === "invalid_session") return unauthorized({ kind: "invalid" });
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
    // As at sign-in (ADR-005 §12 item 3): the new session's user and org, its CSRF token and the
    // **old** session's expiry (item 4).
    const out = VerifyResponse.safeParse({
      ...view,
      csrf_token: csrfToken(session.sessionSecret, r.sessionId),
      expires_at: r.expiresAt.toISOString(),
    });
    if (!out.success) throw new Error("the switched session does not match its contract");
    return new Response(JSON.stringify(out.data), { status: 200, headers });
  });
}
