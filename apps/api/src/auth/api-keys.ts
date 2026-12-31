import { PROBLEM_CONTENT_TYPE, problem } from "@levyrail/contracts";
import {
  type ApiKeyOptions,
  ApiKeyLimitError,
  type ApiKeyScope,
  type Db,
  actionAgents,
  type CancelKeyCursor,
  apiKeys,
  cancelOpenActionsOfKey,
  createApiKey,
  resolveSession,
  revokeApiKey,
  users,
  withOrg,
} from "@levyrail/db";
import { and, desc, eq, isNotNull, lt, or, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { readBounded } from "../routes/actions.js";
import {
  type SessionDeps,
  type SessionState,
  csrfFailed,
  csrfOk,
  keyLimitReached,
  expectedSessionMismatch,
  readSession,
  refuseKey,
  unauthorized,
} from "./session.js";
import { nameOrNull } from "./identity.js";
import { requireRole, roleAtLeast } from "./member-role.js";

/** What the self-service key routes need (ADR-005 §2.9). */
export interface ApiKeyRouteDeps extends SessionDeps {
  /** Pepper and mode (`live` in production → `lr_live_`), as for key verification. */
  readonly apiKey?: ApiKeyOptions;
  /** `LEVYRAIL_FREE_MAX_KEYS` (default 10): unrevoked keys per org. */
  readonly maxLiveKeys?: number;
  /**
   * The per-session limit (`credentialLimit` of `../auth.ts`, bound to the app's deps): `null`
   * counted and allowed, else the `429` or the fail-closed `503`. Absent: no limit is wired.
   */
  readonly credentialLimit?: (bucket: string) => Promise<Response | null>;
  /** The request budget, ms (`timeoutMs` of the app; default 10 000): the cancels after a revocation use half of it (ADR-005 §19). */
  readonly timeoutMs?: number;
  /** One counts-only line per revocation that looked for open actions (ADR-005 §19 point 4). */
  readonly logger?: { info(message: string): void };
}

/** ADR-005 §19: at most this many batches (of the function's own 50) in one call. */
export const REVOKE_CANCEL_MAX_BATCHES = 20;
/** ADR-005 §19: the longest wait for one lock while cancelling, ms. */
export const REVOKE_CANCEL_LOCK_WAIT_MS = 250;

/** `performance.now()` at the start of the request (the budget middleware sets it), else now. */
function requestStartedAt(c: Context): number {
  const v: unknown = (c as unknown as { get(key: string): unknown }).get("requestStartedAt");
  return typeof v === "number" ? v : performance.now();
}

/**
 * ADR-005 §19: after a key's revocation has committed, cancels the actions it proposed that have not
 * started, as the signed-in person, in batches that each commit on their own, inside half of the
 * request's budget (`started` is `performance.now()` at the request's start). It never throws and
 * never changes the answer: the loop is raced against a timer at the deadline, so a batch that waits
 * for a pool connection or for many locks cannot hold the answer back (the batch then ends by
 * itself, starts no further one, and its late counts are not logged). A failure, a lower role or
 * the budget ends the loop and is counted in the one log line (counts only, no id).
 */
export async function cancelOpenActionsAfterRevoke(
  deps: Pick<ApiKeyRouteDeps, "db" | "timeoutMs" | "logger">,
  who: { readonly orgId: string; readonly userId: string; readonly role: string },
  keyId: string,
  started: number,
  maxBatches: number = REVOKE_CANCEL_MAX_BATCHES,
): Promise<void> {
  const deadline = started + Math.floor((deps.timeoutMs ?? 10_000) / 2);
  const left = () => Math.floor(deadline - performance.now());
  const c = { cancelled: 0, skipped: 0, more: false, failed: false };
  const roleRefused = !roleAtLeast(who.role, "approver");
  const flag = { stopped: false };
  const isStopped = (): boolean => flag.stopped;
  const run = async (): Promise<void> => {
    let after: CancelKeyCursor | undefined;
    for (let batch = 0; ; batch++) {
      if (isStopped()) return;
      if (batch >= maxBatches || left() < 1) {
        c.more = true;
        return;
      }
      try {
        const done = await withOrg(deps.db, who.orgId, async (tx) => {
          // Read after the pool wait: a statement limit no longer than the time left, and a short
          // wait for each lock, so that one locked action does not use up the batch (it is
          // skipped, 55P03; the cursor moves past it).
          const time = left();
          if (isStopped() || time < 1) throw new RangeError("the budget of the cancels is spent");
          await tx.execute(
            sql`select set_config('statement_timeout', ${String(time)}, true),
                       set_config('lock_timeout', ${String(Math.min(REVOKE_CANCEL_LOCK_WAIT_MS, time))}, true)`,
          );
          const at = await databaseClock(tx);
          return cancelOpenActionsOfKey(
            tx,
            { orgId: who.orgId, userId: who.userId },
            keyId,
            at,
            after === undefined ? {} : { after },
          );
        });
        if (isStopped()) return;
        c.cancelled += done.cancelled;
        c.skipped += done.skipped.length;
        if (done.next === null) return;
        after = done.next;
      } catch {
        c.failed = true;
        c.more = true;
        return;
      }
    }
  };
  if (!roleRefused) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(
        () => {
          resolve("late");
        },
        Math.max(0, left()),
      );
    });
    const work = run().catch(() => undefined);
    const won = await Promise.race([work.then(() => "done" as const), late]);
    clearTimeout(timer);
    if (won === "late") {
      flag.stopped = true;
      c.more = true;
    }
  }
  try {
    deps.logger?.info(
      `api key revoked: cancelled ${String(c.cancelled)}, skipped ${String(c.skipped)}, more ${String(c.more)}, role not allowed ${String(roleRefused)}, failed ${String(c.failed)}`,
    );
  } catch {
    // a log line never changes the answer
  }
}

/** Scopes are fixed by the kind of key, never chosen by the caller (ADR-005 §2.9). */
export const AGENT_KEY_SCOPES: readonly ApiKeyScope[] = [
  "actions:write",
  "actions:read",
  "receipts:read",
];
/**
 * A human key is its user's: what a session of that user may do (ADR-005 §2.3, §2.9).
 * `policies:write` and `kill_switch:write` are person's scopes, known to the database since
 * migration 0036; the database refuses them on a key without a user.
 */
export const HUMAN_KEY_SCOPES: readonly ApiKeyScope[] = [
  "actions:read",
  "receipts:read",
  "approvals:decide",
  "policies:write",
  "kill_switch:write",
];

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_BODY = 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const LIMIT = /^([1-9][0-9]?|100)$/;
const CURSOR = /^[A-Za-z0-9_-]{1,512}$/;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...NO_STORE },
  });
const refused = (code: "validation_failed" | "not_found", detail?: string) => {
  const p = problem(code, detail === undefined ? undefined : { detail });
  return new Response(JSON.stringify(p), {
    status: p.status,
    headers: { "Content-Type": PROBLEM_CONTENT_TYPE, ...NO_STORE },
  });
};

interface KeyRow {
  id: string;
  prefix: string;
  scopes: string[];
  createdAt: Date;
  /** `created_at` to the microsecond, as text: a JS Date keeps milliseconds only. */
  createdAtUs: string;
  revokedAt: Date | null;
  agentName: string | null;
  userId: string | null;
  userName: string | null;
  /** A sandbox key (ADR-014 §2.1); a person's key never is (the table's check). */
  sandbox: boolean;
}

/** A key as it is listed: never the secret or its hash (they are not even selected). */
function view(r: KeyRow) {
  const common = {
    id: r.id,
    prefix: r.prefix,
    scopes: r.scopes,
    created_at: r.createdAt.toISOString(),
    revoked_at: r.revokedAt === null ? null : r.revokedAt.toISOString(),
  };
  return r.userId !== null
    ? { ...common, kind: "human", user: { id: r.userId, display_name: nameOrNull(r.userName) } }
    : { ...common, kind: "agent", agent_name: r.agentName ?? "", sandbox: r.sandbox };
}

/**
 * Keys **of this org**, read under `withOrg(orgId)`. The filter on `org_id` is explicit: the
 * row-level policy also shows an agency the keys of its clients, and these routes are about
 * "the session's org" only (ADR-005 §2.9). Keys of neither an agent nor a person (tax-era keys
 * made by scripts) have no `kind` in the contract and are not listed.
 */
const keysOf = (tx: Db) =>
  tx
    .select({
      id: apiKeys.id,
      prefix: apiKeys.prefix,
      scopes: apiKeys.scopes,
      createdAt: apiKeys.createdAt,
      createdAtUs: sql<string>`to_char(${apiKeys.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      revokedAt: apiKeys.revokedAt,
      agentName: actionAgents.name,
      userId: apiKeys.userId,
      userName: users.displayName,
      sandbox: apiKeys.sandbox,
    })
    .from(apiKeys)
    .leftJoin(actionAgents, eq(actionAgents.id, apiKeys.agentId))
    .leftJoin(users, eq(users.id, apiKeys.userId))
    .$dynamic();
const ownKey = (orgId: string) =>
  and(eq(apiKeys.orgId, orgId), or(isNotNull(apiKeys.agentId), isNotNull(apiKeys.userId)));

/**
 * The cursor is the last key of the page: its `created_at` to the microsecond and its id. With
 * milliseconds only, a key created in the same millisecond as the cursor's would be skipped.
 */
const encodeCursor = (r: KeyRow) =>
  Buffer.from(`${r.createdAtUs}|${r.id}`, "utf8").toString("base64url");
const CURSOR_AT = /^2[0-9]{3}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/;
function decodeCursor(raw: string): { at: string; id: string } | null {
  if (!CURSOR.test(raw)) return null;
  const [at = "", id = ""] = Buffer.from(raw, "base64url").toString("utf8").split("|");
  // Only what the database will take as a timestamp: its own format, a real calendar date.
  if (!UUID.test(id) || !CURSOR_AT.test(at)) return null;
  const ms = Date.parse(`${at.slice(0, 23)}Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 23) === at.slice(0, 23)
    ? { at, id }
    : null;
}

type Active = Extract<SessionState, { kind: "active" }>;

/** The session ended, or its org was locked, while the request was still being sent (R6-14b). */
class SessionEnded extends Error {
  constructor(readonly state: SessionState) {
    super("the session is no longer active");
  }
}

/**
 * R6-14b: a body may take the whole request budget to arrive, so the session that was active
 * before it is read again in the transaction that makes the key, by the same credential and on the
 * database's clock (READ COMMITTED: a sign-out or a lock committed since is seen).
 */
async function stillActive(tx: Db, s: Active): Promise<void> {
  const now = await resolveSession(tx, s.sessionId, s.secretHash);
  if (now === null || !now.active) throw new SessionEnded({ kind: "invalid" });
  if (now.locked !== undefined)
    throw new SessionEnded({ kind: "locked", sessionId: s.sessionId, orgId: s.session.orgId });
}

/**
 * The database's clock, rounded up to the millisecond a JS Date can carry. Read as text in one
 * fixed UTC form, like `created_at` in the list: `::text` follows the session's `DateStyle` and
 * `TimeZone`, and a JS Date reads only the ISO form.
 */
export async function databaseClock(tx: Pick<Db, "execute">): Promise<Date> {
  const clock: unknown = await tx.execute(
    sql`select to_char((date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at`,
  );
  const at = new Date((clock as { rows: { at: string }[] }).rows[0]?.at ?? Number.NaN);
  if (Number.isNaN(at.getTime())) throw new Error("database clock unreadable");
  return at;
}

/**
 * `GET /v1/api-keys`, `POST /v1/api-keys`, `POST /v1/api-keys/{id}/revoke` (ADR-005 §2.9).
 * Session only: a key never mints, lists or revokes keys. All three need the CSRF token, the
 * list too. Org and user come from the session, never from the request (hard rule 2).
 */
export function registerApiKeyRoutes(app: Hono, deps: ApiKeyRouteDeps): void {
  const maxLiveKeys = deps.maxLiveKeys ?? 10;
  if (!Number.isInteger(maxLiveKeys) || maxLiveKeys < 1 || maxLiveKeys > 1000)
    throw new RangeError("LEVYRAIL_FREE_MAX_KEYS must be an integer from 1 to 1000");

  /** The session of the request, or the answer that refuses it. */
  const signedIn = async (c: Context): Promise<Active | Response> => {
    const key = refuseKey(c);
    if (key !== null) return key;
    const state = await readSession(deps, c);
    if (state.kind !== "active") return unauthorized(state);
    // Before the CSRF token (ADR-005 §9 item 4): the tab's session is not the cookie's.
    const changed = expectedSessionMismatch(deps, c, state.sessionId);
    if (changed !== null) return changed;
    if (!csrfOk(deps, c, state.sessionId)) return csrfFailed();
    // Then the per-session limit, once, before the body (ADR-005 §2.5; spec §6.3b), like the shared gates.
    return (await deps.credentialLimit?.(`session:${state.sessionId}`)) ?? state;
  };

  app.get("/v1/api-keys", async (c) => {
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    const query = c.req.queries();
    if (Object.keys(query).some((k) => k !== "limit" && k !== "cursor"))
      return refused("validation_failed", "unknown query parameter");
    const [rawLimit, ...moreLimits] = query.limit ?? [];
    const [rawCursor, ...moreCursors] = query.cursor ?? [];
    if (moreLimits.length > 0 || moreCursors.length > 0)
      return refused("validation_failed", "a query parameter is given twice");
    if (rawLimit !== undefined && !LIMIT.test(rawLimit))
      return refused("validation_failed", "limit must be 1 to 100");
    const cursor = rawCursor === undefined ? undefined : decodeCursor(rawCursor);
    if (cursor === null) return refused("validation_failed", "cursor is not valid");
    const limit = rawLimit === undefined ? 25 : Number(rawLimit); // spec §1: default 25
    const { orgId } = state.session;
    const rows: KeyRow[] = await withOrg(deps.db, orgId, (tx) =>
      keysOf(tx)
        .where(
          and(
            ownKey(orgId),
            cursor === undefined
              ? undefined
              : or(
                  lt(apiKeys.createdAt, sql`${cursor.at}::timestamptz`),
                  and(
                    eq(apiKeys.createdAt, sql`${cursor.at}::timestamptz`),
                    lt(apiKeys.id, cursor.id),
                  ),
                ),
          ),
        )
        // Newest first; the id breaks ties so a page boundary never drops or repeats a key.
        .orderBy(desc(apiKeys.createdAt), desc(apiKeys.id))
        .limit(limit + 1),
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return json(200, {
      data: page.map(view),
      next_cursor: rows.length > limit && last !== undefined ? encodeCursor(last) : null,
    });
  });

  app.post("/v1/api-keys", async (c) => {
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    if (!/^application\/json\s*(;|$)/i.test(c.req.header("Content-Type") ?? ""))
      return refused("validation_failed", "Content-Type must be application/json");
    const text = await readBounded(c.req.raw, MAX_BODY);
    if (text === null) return refused("validation_failed", "body too large");
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return refused("validation_failed", "body is not JSON");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body))
      return refused("validation_failed", "body must be an object");
    const { kind, agent_name: agentName, sandbox } = body as Record<string, unknown>;
    const names = Object.keys(body);
    // Strict: a body naming an org, a user or scopes is refused, not ignored (hard rule 2).
    if (kind === "human") {
      if (names.length !== 1) return refused("validation_failed", "unknown field");
    } else {
      if (
        kind !== "agent" ||
        names.some((k) => k !== "kind" && k !== "agent_name" && k !== "sandbox")
      )
        return refused("validation_failed", "kind must be agent or human, with its own fields");
      // Only `true` (ADR-014 §2.1): absent is a real key; false, null or a string is not a flag.
      if ("sandbox" in body && sandbox !== true)
        return refused("validation_failed", "sandbox is only ever true");
      if (typeof agentName !== "string" || !AGENT_NAME.test(agentName))
        return refused("validation_failed", "agent_name is not valid");
    }

    // ADR-017 §2.2: any role makes its own person key; an agent key needs `admin`. The kind comes
    // from the body, so this is the first check that can run once the shape is known.
    if (kind === "agent") {
      const refusal = requireRole(c, state.session.role, "admin");
      if (refusal !== null) return refusal;
    }
    const { orgId, userId } = state.session;
    let created: KeyRow & { key: string };
    try {
      created = await withOrg(deps.db, orgId, async (tx) => {
        await stillActive(tx, state);
        // An agent key: the agent is found or created by name in the session's org (unique per
        // org). A human key: the session's own user, nobody else's (hard rule 2).
        let owner: { agentId: string } | { userId: string };
        if (kind === "human") owner = { userId };
        else {
          await tx
            .insert(actionAgents)
            .values({ orgId, name: agentName as string })
            .onConflictDoNothing();
          const [agent] = await tx
            .select({ id: actionAgents.id })
            .from(actionAgents)
            .where(and(eq(actionAgents.orgId, orgId), eq(actionAgents.name, agentName as string)));
          if (agent === undefined) throw new Error("agent not found after insert");
          owner = { agentId: agent.id };
        }
        // Always with the creator and the limit: without them the database neither counts the
        // key nor records who made it (review of #344).
        const key = await createApiKey(
          tx,
          orgId,
          kind === "human" ? HUMAN_KEY_SCOPES : AGENT_KEY_SCOPES,
          {
            ...deps.apiKey,
            ...owner,
            createdBy: { userId, maxLiveKeys },
            ...(sandbox === true ? { sandbox: true } : {}),
          },
        );
        const [row] = await keysOf(tx).where(and(ownKey(orgId), eq(apiKeys.id, key.id)));
        if (row === undefined) throw new Error("key not found after insert");
        return { ...row, key: key.key };
      });
    } catch (e) {
      if (e instanceof ApiKeyLimitError) return keyLimitReached();
      if (e instanceof SessionEnded) return unauthorized(e.state);
      throw e;
    }
    // The secret appears here and nowhere else: shown once, never stored, never logged.
    return json(201, { ...view(created), key: created.key });
  });

  app.post("/v1/api-keys/:id/revoke", async (c) => {
    const started = requestStartedAt(c);
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    const id = c.req.param("id");
    if (!UUID.test(id)) return refused("not_found");
    const { orgId, userId } = state.session;
    const row = await withOrg(deps.db, orgId, async (tx) => {
      // The session's own org only: an agency's session does not reach a client's key here,
      // although the database would let it (the same generic 404 as an unknown id).
      const [own] = await tx
        .select({ id: apiKeys.id, userId: apiKeys.userId })
        .from(apiKeys)
        .where(and(ownKey(orgId), eq(apiKeys.id, id)));
      if (own === undefined) return undefined;
      // ADR-017 §2.2: any role revokes its own person key; another key needs `admin`.
      if (own.userId !== userId && !roleAtLeast(state.session.role, "admin")) return "forbidden";
      // Already revoked changes nothing and answers the same body.
      // The database's clock, like `created_at`: the audit trail never shows a revocation
      // before the creation because this host's clock is behind. Rounded up to the millisecond
      // a JS Date can carry.
      const at = await databaseClock(tx);
      await revokeApiKey(tx, id, at, { revokedByUserId: userId });
      const [after] = await keysOf(tx).where(and(ownKey(orgId), eq(apiKeys.id, id)));
      return after;
    });
    if (row === "forbidden")
      return requireRole(c, state.session.role, "admin") ?? refused("not_found");
    if (row === undefined) return refused("not_found");
    // ADR-005 §19: the revocation has committed; now the actions it proposed that have not started.
    // Also when the key was already revoked: a second call finishes what the first one left.
    await cancelOpenActionsAfterRevoke(
      deps,
      { orgId, userId, role: state.session.role },
      id,
      started,
    );
    return json(200, view(row));
  });
}
