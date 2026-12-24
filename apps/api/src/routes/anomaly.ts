// Anomaly alerts and their settings (docs/api-spec-v1.md §4.6a; docs/debut/f4-anomaly-kill-switch-
// spec.md; ADR-008 §2.5a). Person only, the reads too: the alerts and the guard's own settings
// are the org's, and an agent key must never read or weaken its guard. The org and the user come
// from the credential, never from the request (hard rule 2).
import {
  AnomalyAlertList,
  AnomalySettings,
  SetAnomalySettingsRequest,
} from "@levyrail/contracts/api";
import {
  ActionError,
  type AnomalySettingsRead,
  AnomalySettingsBusy,
  AnomalySettingsInvalid,
  listAnomalyAlerts,
  readAnomalySettings,
  setAnomalySettings,
  withOrgSnapshot,
} from "@levyrail/db";
import type { Context, Hono } from "hono";
import { type Env, requireScope, requireScopeFor } from "../auth.js";
import { credentialRole } from "../auth/credential-role.js";
import { requireRole } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { notFound, parseBody } from "./actions.js";

/** Longest wait of a save for its lock: past it nothing was changed and the answer is a 503. */
const SAVE_WAIT_MS = 2_000;

const onOff = (b: boolean): "on" | "off" => (b ? "on" : "off");

function settingsBody(s: AnomalySettingsRead): AnomalySettings {
  const out = AnomalySettings.safeParse({
    spend_rate: {
      enabled: s.spendRate.enabled,
      threshold: s.spendRate.threshold,
      auto_switch: onOff(s.spendRate.autoSwitch),
      source: s.source,
    },
    failure_burst: {
      enabled: s.failureBurst.enabled,
      threshold: s.failureBurst.threshold,
      auto_switch: onOff(s.failureBurst.autoSwitch),
      source: s.source,
    },
    overage: { enabled: s.overage.enabled, source: s.source },
    updated_at: s.updatedAt?.toISOString() ?? null,
  });
  // The answer must match its contract: a mismatch is an error, never a wrong body.
  if (!out.success) throw new Error("anomaly settings do not match their contract");
  return out.data;
}

/** The refusal of a request that is not a person's or carries a query parameter, else null. */
function refusal(c: Context<Env>): Response | null {
  if (c.get("auth").userId === undefined)
    return problemResponse(c, "wrong_principal_kind", { detail: "needs a person's credential" });
  if (Object.keys(c.req.queries()).length > 0)
    return problemResponse(c, "validation_failed", { detail: "unknown query parameter" });
  return null;
}

export function registerAnomalyRoutes(app: Hono<Env>, deps: ApiDeps): void {
  app.get("/v1/anomaly/alerts", requireScope(deps, "actions:read"), async (c) => {
    const refused = refusal(c);
    if (refused !== null) return refused;
    const key = c.get("auth");
    const read = await withOrgSnapshot(deps.db, key.orgId, (tx) => listAnomalyAlerts(tx));
    const out = AnomalyAlertList.safeParse({
      data: read.alerts.map((a) => ({
        id: a.id,
        rule: a.rule,
        recorded_at: a.recordedAt.toISOString(),
        window_start: a.windowStart.toISOString(),
        window_end: a.windowEnd.toISOString(),
        observed: a.observed,
        threshold: a.threshold,
        api_key_id: a.apiKeyId,
        budget:
          a.budgetId === null || a.currency === null
            ? null
            : { budget_id: a.budgetId, currency: a.currency },
        // Exact integers as strings, never a JS number (hard rule 1).
        spend:
          a.observedMicros === null || a.limitMicros === null
            ? null
            : {
                observed_micros: a.observedMicros.toString(),
                limit_micros: a.limitMicros.toString(),
              },
        kill_switch:
          a.switchScope === null
            ? null
            : { scope: a.switchScope, api_key_id: a.switchScope === "api_key" ? a.apiKeyId : null },
      })),
      more: read.more,
    });
    if (!out.success) throw new Error("anomaly alerts do not match their contract");
    return c.json(out.data, 200);
  });

  app.get("/v1/anomaly/settings", requireScope(deps, "actions:read"), async (c) => {
    const refused = refusal(c);
    if (refused !== null) return refused;
    const key = c.get("auth");
    const read = await withOrgSnapshot(deps.db, key.orgId, (tx) => readAnomalySettings(tx));
    return c.json(settingsBody(read), 200);
  });

  // A person saves; an agent key is `wrong_principal_kind` whatever its scopes: the scope asked of
  // an agent key is `actions:read`, which every agent key holds, so the refusal is its answer
  // (the pattern of POST /v1/policy/versions).
  app.put(
    "/v1/anomaly/settings",
    requireScopeFor(deps, (k) => (k.userId === undefined ? "actions:read" : "kill_switch:write")),
    async (c) => {
      const refused = refusal(c);
      if (refused !== null) return refused;
      const key = c.get("auth");
      const userId = key.userId;
      if (userId === undefined) throw new Error("unreachable: a person was required above");
      // ADR-017 §2.2: needs `admin`, read before the body (spec §6.3b).
      const roleRefused = requireRole(c, await credentialRole(deps, key), "admin");
      if (roleRefused !== null) return roleRefused;
      const body = await parseBody(c, SetAnomalySettingsRequest);
      if (body instanceof Response) return body;
      const values = {
        spendRate: {
          enabled: body.spend_rate.enabled,
          threshold: body.spend_rate.threshold,
          autoSwitch: body.spend_rate.auto_switch === "on",
        },
        failureBurst: {
          enabled: body.failure_burst.enabled,
          threshold: body.failure_burst.threshold,
          autoSwitch: body.failure_burst.auto_switch === "on",
        },
        overage: { enabled: body.overage.enabled },
      };
      // Idempotent by state (§4.6a): the body the org already has changes nothing, not even
      // `updated_at`. Two saves race by the last one winning either way.
      const now = await withOrgSnapshot(deps.db, key.orgId, (tx) => readAnomalySettings(tx));
      if (
        now.source === "set" &&
        now.spendRate.enabled === values.spendRate.enabled &&
        now.spendRate.threshold === values.spendRate.threshold &&
        now.spendRate.autoSwitch === values.spendRate.autoSwitch &&
        now.failureBurst.enabled === values.failureBurst.enabled &&
        now.failureBurst.threshold === values.failureBurst.threshold &&
        now.failureBurst.autoSwitch === values.failureBurst.autoSwitch &&
        now.overage.enabled === values.overage.enabled
      )
        return c.json(settingsBody(now), 200);
      try {
        const saved = await setAnomalySettings(deps.db, key.orgId, {
          ...values,
          userId,
          waitMs: SAVE_WAIT_MS,
        });
        return c.json(settingsBody(saved), 200);
      } catch (e) {
        // Nothing was changed: the client reads the settings again (§4.6a).
        if (e instanceof AnomalySettingsBusy)
          return problemResponse(
            c,
            "service_unavailable",
            { detail: "the settings were not saved; try again" },
            { "Retry-After": "1" },
          );
        if (e instanceof AnomalySettingsInvalid)
          return problemResponse(c, "validation_failed", { detail: "a value is out of range" });
        // A user who is not of the org cannot be a credential's user; the database says so anyway
        // and the answer is the generic 404, never a 500 (as in kill-switch.ts).
        if (e instanceof ActionError && e.code === "forbidden") {
          deps.logger?.error("anomaly settings: setter refused the user", e.code);
          return notFound();
        }
        throw e;
      }
    },
  );
}
