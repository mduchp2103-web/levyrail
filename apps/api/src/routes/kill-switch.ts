// The kill switch of an org and of its keys (docs/api-spec-v1.md §4.6; ADR-008 §2.5; docs/lev-012/
// spec.md §5.1). A person sets it; any credential of the org reads it. The org and the user come
// from the credential, never from the body (hard rule 2).
import { normalizeText } from "@levyrail/contracts";
import {
  KillSwitchStatus,
  SetKillSwitchRequest,
  type KillSwitchRecord,
} from "@levyrail/contracts/api";
import {
  ActionError,
  AccountLocked,
  KILL_SWITCH_WAIT_MS,
  KillSwitchBusy,
  KillSwitchInvalid,
  readKillSwitchRules,
  readKillSwitchSetBy,
  readKillSwitchStatus,
  setKillSwitch,
  withOrgSnapshot,
} from "@levyrail/db";
import type { Hono } from "hono";
import { type Env, requireScope } from "../auth.js";
import { credentialRole } from "../auth/credential-role.js";
import { requireRole } from "../auth/member-role.js";
import { type ApiDeps, KILL_SWITCH_MARGIN_MS, killSwitchBudgetMs } from "../deps.js";
import { problemResponse } from "../problems.js";
import { notFound, parseBody } from "./actions.js";

const MIN_WAIT_MS = 500;

export function registerKillSwitchRoutes(app: Hono<Env>, deps: ApiDeps): void {
  const now = () => (deps.now ?? (() => new Date()))();
  // The setter must answer `kill_switch_busy` before the request's budget ends (503 either way,
  // but this one says nothing was switched). The budget of this route is its own (#542 item 2):
  // with a configured wait it is `max(timeoutMs, wait + margin)`, so the wait is the configured
  // one in full (20 s at the defaults, above the 15 s idle limit of the runtime roles, spec
  // §5.1); without one it is the ordinary budget less the margin.
  const waitMs = Math.min(
    deps.killSwitchWaitMs ?? KILL_SWITCH_WAIT_MS,
    Math.max(MIN_WAIT_MS, killSwitchBudgetMs(deps) - KILL_SWITCH_MARGIN_MS),
  );

  app.get("/v1/kill-switch", requireScope(deps, "actions:read"), async (c) => {
    const key = c.get("auth");
    // One snapshot for the three reads: who set a switch is about the row the status shows.
    const { read, setBy, rules } = await withOrgSnapshot(deps.db, key.orgId, async (tx) => ({
      read: await readKillSwitchStatus(tx, key.orgId),
      setBy: await readKillSwitchSetBy(tx, key.orgId),
      rules: await readKillSwitchRules(tx),
    }));
    // Who set the latest row of a switch (ADR-008 §2.5a), and for the system's the rule of the
    // alert that turned it on. Absent for a switch that never had a row. Never the reason text.
    const who = (scope: "org" | "api_key", apiKeyId: string | null) => {
      const by = setBy.find((s) => s.scope === scope && s.apiKeyId === apiKeyId);
      if (by === undefined) return {};
      const rule =
        by.setBy === "system"
          ? (rules.find((r) => r.scope === scope && r.apiKeyId === apiKeyId)?.rule ?? null)
          : null;
      return { set_by: by.setBy, rule };
    };
    const out = KillSwitchStatus.safeParse({
      org: {
        state: read.org.state,
        since: read.org.since?.toISOString() ?? null,
        ...who("org", null),
      },
      api_keys: read.apiKeys.map((k) => ({
        api_key_id: k.apiKeyId,
        state: k.state,
        since: k.since.toISOString(),
        ...who("api_key", k.apiKeyId),
      })),
      global: read.global,
    });
    // The answer must match its contract: a mismatch is an error, never a wrong body.
    if (!out.success) throw new Error("kill switch status does not match its contract");
    return c.json(out.data, 200);
  });

  app.post("/v1/kill-switch", requireScope(deps, "kill_switch:write"), async (c) => {
    const key = c.get("auth");
    // A person sets it (ADR-008 §2.5): a credential with no user is refused, whatever its scopes.
    if (key.userId === undefined)
      return problemResponse(c, "wrong_principal_kind", { detail: "needs a person's credential" });
    // ADR-017 §2.2: needs `admin`, read before the body (spec §6.3b).
    const refused = requireRole(c, await credentialRole(deps, key), "admin");
    if (refused !== null) return refused;
    const body = await parseBody(c, SetKillSwitchRequest);
    if (body instanceof Response) return body;
    // The contract counts the reason after NFC (spec §4.7), so it is stored after NFC: the
    // database counts what it is given (review of #527, S1).
    const reason = normalizeText(body.reason);
    try {
      const row = await setKillSwitch(deps.db, key.orgId, {
        userId: key.userId,
        scope: body.scope,
        apiKeyId: body.scope === "api_key" ? (body.api_key_id ?? null) : null,
        state: body.state,
        reason,
        waitMs,
      });
      // A switch that was never set and stays off has no row: nothing was stored, and the answer
      // says what was asked (docs/api-spec-v1.md §4.6, to be confirmed by C3 on this PR).
      const record: KillSwitchRecord =
        row === null
          ? {
              scope: body.scope,
              api_key_id: body.scope === "api_key" ? (body.api_key_id ?? null) : null,
              state: body.state,
              reason,
              occurred_at: now().toISOString(),
            }
          : {
              scope: row.scope,
              api_key_id: row.apiKeyId,
              state: row.state,
              reason: row.reason,
              occurred_at: row.occurredAt.toISOString(),
            };
      return c.json(record, row === null ? 200 : 201);
    } catch (e) {
      if (e instanceof KillSwitchBusy) return problemResponse(c, "kill_switch_busy");
      // The operator's lock of the account (0042): a fixed 403, not retryable, no reason (#626).
      if (e instanceof AccountLocked) return problemResponse(c, "account_locked");
      if (e instanceof KillSwitchInvalid)
        return problemResponse(c, "validation_failed", {
          detail: "the reason is refused: remove long tokens, keys or hidden characters",
        });
      // An unknown key and another org's key are the same generic 404 (§1.4).
      // (A user who is not of the org cannot be a credential's user; the database says so anyway
      // and the answer is the same generic 404 as in actions.ts, never a 500.)
      if (e instanceof ActionError && (e.code === "not_found" || e.code === "forbidden")) {
        // Logged by code only (never the message or params): a grant or policy fault of the
        // deployment would otherwise look like an unknown key (review of #527, N2).
        if (e.code === "forbidden")
          deps.logger?.error("kill switch: setter refused the user", e.code);
        return notFound();
      }
      throw e;
    }
  });
}
