// LEV-012 A5b (docs/api-spec-v1.md §4.2; ADR-007 §2.3): `POST /v1/actions/{id}/execution-token`.
// The server builds the token (packages/actions-core/execution-token), the database stores only
// its sha256 and enforces "one token per action, ever". The key never leaves the environment.
import { type ProblemCode, parseAgentIdempotencyKey, uuidv7 } from "@levyrail/contracts";
import { ExecutionTokenRequest, type ExecutionTokenResponse } from "@levyrail/contracts/api";
import { TokenKeyError, mintExecutionToken } from "@levyrail/actions-core";
import {
  ExecutionTokenError,
  findOwnedAction,
  issueExecutionTokenChecked,
  readExecutionTokenBinding,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { type Env, requireScope } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { notFound, parseBody } from "./actions.js";
import { agentPrincipal } from "./agent-principal.js";
import { busyAnswer, databaseBusy } from "./database-busy.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_TTL_SECONDS = 600;
/**
 * A token expires on a whole second, and the database refuses one whose second has already passed
 * when it looks (after its locks). Counted from the whole second before the request, an expiry
 * `ttl` seconds on is only `ttl − fraction` ahead, and for 1 second that margin can be gone before
 * the check. Two seconds on always leaves more than one second: so the lifetime is at least 1 s and
 * at most 2 s for a one- or two-second ask (spec §4.2).
 */
const MIN_EXPIRY_OFFSET_SECONDS = 2;

const fail = (c: Context<Env>, code: ProblemCode, detail?: string) =>
  problemResponse(c, code, detail === undefined ? {} : { detail });

export function registerExecutionTokenRoute(app: Hono<Env>, deps: ApiDeps): void {
  app.post("/v1/actions/:id/execution-token", requireScope(deps, "actions:write"), async (c) => {
    const key = c.get("auth");
    if (key.agentId === undefined || key.keyId === null)
      return fail(c, "wrong_principal_kind", "needs an agent key");
    const keyId = key.keyId;
    const id = c.req.param("id");
    const body = await parseBody(c, ExecutionTokenRequest, {});
    if (body instanceof Response) return body;
    const idem = parseAgentIdempotencyKey(c.req.header("Idempotency-Key"));
    if (!idem.ok) return fail(c, idem.problem.code, idem.problem.detail);
    if (!UUID.test(id)) return notFound();
    // Without signing keys no token can be built: nothing is written, the caller may retry.
    const keys = deps.tokenKeys;
    if (keys === undefined)
      return fail(c, "service_unavailable", "execution tokens are not configured");
    const agentId = key.agentId;
    try {
      // Read first, then issue in its own transaction: `issueExecutionTokenChecked` commits the
      // stop to INVALIDATED when the wallet's limits no longer allow an `x402.payment` (ADR-009
      // §2.4a). The binding's four values are immutable, so reading them before the issue's locks
      // is safe (packages/db readExecutionTokenBinding).
      const read = await withOrg(deps.db, key.orgId, async (tx) => {
        // The agent's own action only (api-spec §1.4): the same 404 as an unknown id.
        const owned = await findOwnedAction(tx, agentPrincipal(key, agentId), id);
        if (owned === undefined) return null;
        // Spec §4.2: a managed action never gets a token; and a delegated action that was closed
        // before it held anything (DENIED, rejected) has no hold to bind. Both are the caller's own
        // action, so the answer is 409 naming the state, never the generic 404 (issue #772).
        if (owned.executionMode !== "delegated") return { refused: "managed" };
        const binding = await readExecutionTokenBinding(tx, id);
        if (binding === null)
          return owned.authorizationStatus === "AUTHORIZED"
            ? null
            : { refused: owned.authorizationStatus };
        // The lifetime counts from the database clock, in whole seconds (a day's clock skew of
        // the API server must not break the database's own window check).
        const clock: unknown = await tx.execute(
          sql`select floor(extract(epoch from clock_timestamp()))::bigint as s`,
        );
        const rows = Array.isArray(clock) ? clock : (clock as { rows: unknown[] }).rows;
        return { binding, nowSeconds: Number((rows[0] as { s: string | number }).s) };
      });
      if (read === null) return notFound();
      if ("refused" in read) return fail(c, "action_not_executable", read.refused);
      const { binding, nowSeconds } = read;
      // The deployment's cap (ADR-007 §2.3) only lowers what a request may ask for.
      const cap = Math.min(deps.tokenTtlSeconds ?? MAX_TTL_SECONDS, MAX_TTL_SECONDS);
      const ttl = Math.min(body.ttl_seconds ?? MAX_TTL_SECONDS, cap);
      const expiresAtSeconds = nowSeconds + Math.max(ttl, MIN_EXPIRY_OFFSET_SECONDS);
      const tokenId = uuidv7();
      const fresh = mintExecutionToken(keys, {
        tokenId,
        actionId: id,
        orgId: binding.orgId,
        snapshotHash: binding.snapshotHash,
        reservationId: binding.reservationId,
        expiresAtSeconds,
      });
      const row = await issueExecutionTokenChecked(
        deps.db,
        key.orgId,
        {
          actionId: id,
          tokenId,
          apiKeyId: keyId,
          kid: fresh.kid,
          tokenHash: fresh.tokenHash,
          expiresAt: new Date(expiresAtSeconds * 1000),
          idempotencyKey: idem.key,
        },
        (deps.now ?? (() => new Date()))(),
      );
      // The wallet refused: the action is INVALIDATED and both holds are back, committed.
      if ("refused" in row) return fail(c, "action_not_executable", row.refused);
      // A replay: the stored row decides (token id, expiry and, after a key rotation, the kid
      // it was signed with), never the new request or the active key.
      const out = !row.replayed
        ? { token: fresh.token, row }
        : {
            token: mintExecutionToken(
              keys,
              {
                tokenId: row.tokenId,
                actionId: row.actionId,
                orgId: row.orgId,
                snapshotHash: row.snapshotHash,
                reservationId: row.reservationId,
                expiresAtSeconds: Math.floor(row.expiresAt.getTime() / 1000),
              },
              row.kid,
            ).token,
            row,
          };
      const res: ExecutionTokenResponse = {
        action_id: id,
        execution_token: out.token,
        expires_at: out.row.expiresAt.toISOString(),
        snapshot_hash: out.row.snapshotHash,
      };
      return c.json(res, out.row.replayed ? 200 : 201);
    } catch (e) {
      // A stored token signed with a key this process no longer holds: a configuration fault,
      // never answered with a new token.
      if (e instanceof TokenKeyError)
        return fail(c, "service_unavailable", "the signing key of this token is not configured");
      if (databaseBusy(e)) return busyAnswer(c);
      if (!(e instanceof ExecutionTokenError)) throw e;
      switch (e.code) {
        case "action_not_found":
          return notFound();
        case "token_already_issued":
        case "hold_expired":
        case "budget_blocked":
          return fail(c, e.code);
        case "action_not_executable":
        case "hold_not_reserved":
          return fail(c, "action_not_executable", e.detail);
        case "kill_switch_active": {
          const scope = /\((global|org|api_key)\)/.exec(e.detail)?.[1] as
            "global" | "org" | "api_key" | undefined;
          return problemResponse(c, "kill_switch_active", scope === undefined ? {} : { scope });
        }
        case "token_lifetime":
          // The window closed between reading the clock and the check (a long lock wait): nothing
          // was written, and the same request again is judged afresh.
          return fail(
            c,
            "service_unavailable",
            "the token window was missed; send the request again",
          );
      }
    }
  });
}
