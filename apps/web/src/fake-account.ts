/**
 * In-memory stand-in for the account-side API (`AccountApi`), for tests and local development
 * only; like fake-api.ts it is never imported by the production entry point. It follows
 * api-spec §4.6, §6.4, §6.5: everything is scoped to the signed-in org, another org's key id is
 * the generic 404, a key's secret is returned once and never stored, revocation repeats with the
 * same answer, and switch changes are appended (the state is the latest row).
 */
import { ApiProblem } from "./api.js";
import { AGENT_NAME } from "./planned-account.js";
import type { AnomalyAlert, AnomalyApi, AnomalySettings, SetAnomalySettings } from "./anomaly.js";
import type { AccountApi, ApiKey, KillSwitchRecord, KillSwitchStatus } from "./planned-account.js";

export interface FakeAccount {
  readonly orgId: string;
  readonly user: { readonly id: string; readonly display_name: string | null };
  readonly keys: ApiKey[];
  readonly dailyLimit: number;
  readonly usedToday: number;
  /** Anomaly alerts of the org, newest first (LEV-019); none when absent. */
  readonly alerts?: readonly AnomalyAlert[];
}
export interface FakeAccountApi extends AccountApi, AnomalyApi {
  signInAs(orgId: string | null): void;
  /** The operator's switch; tenants only ever see its state. */
  setGlobalSwitch(state: "on" | "off"): void;
}

const AGENT_SCOPES = ["actions:write", "actions:read", "receipts:read"];
const HUMAN_SCOPES = [
  "actions:read",
  "receipts:read",
  "approvals:decide",
  "policies:write",
  "kill_switch:write",
];
const problem = (status: number, code: string) => new ApiProblem({ status, code });
/** A reason a person can read: 1–500 characters with something visible (api-spec §4.7). */
const readable = (text: string) => text.trim() !== "" && text.length <= 500;

export function createFakeAccountApi(
  seed: readonly FakeAccount[],
  {
    now = () => new Date("2026-12-01T10:00:00Z"),
    maxKeys = 10,
    pageSize = 100,
  }: { now?: () => Date; maxKeys?: number; pageSize?: number } = {},
): FakeAccountApi {
  const accounts = structuredClone(seed);
  // The server lists every agent key with its flag (ADR-014 §2.1); a seed may leave it out.
  for (const a of accounts)
    a.keys.forEach((k, i) => {
      if (k.kind === "agent" && k.sandbox === undefined) a.keys[i] = { ...k, sandbox: false };
    });
  const switches = new Map<string, KillSwitchRecord[]>(accounts.map((a) => [a.orgId, []]));
  let globalState: "on" | "off" = "off";
  let current: FakeAccount | null = null;
  let serial = 0;
  /** Saved anomaly settings per org; an org without one has the defaults (F4 spec D1, D2). */
  const anomaly = new Map<string, { body: SetAnomalySettings; at: string }>();
  const settingsOf = (orgId: string): AnomalySettings => {
    const row = anomaly.get(orgId);
    if (row === undefined)
      return {
        spend_rate: { enabled: true, threshold: 50, auto_switch: "off", source: "default" },
        failure_burst: { enabled: true, threshold: 5, auto_switch: "on", source: "default" },
        overage: { enabled: true, source: "default" },
        updated_at: null,
      };
    const { body, at } = row;
    return {
      spend_rate: { ...body.spend_rate, source: "set" },
      failure_burst: { ...body.failure_burst, source: "set" },
      overage: { ...body.overage, source: "set" },
      updated_at: at,
    };
  };
  const whole = (n: unknown, max: number) =>
    typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= max;
  const account = (): FakeAccount => {
    if (current === null) throw problem(401, "unauthorized");
    return current;
  };
  const key = (id: string): ApiKey => {
    const found = account().keys.find((k) => k.id === id);
    if (found === undefined) throw problem(404, "not_found");
    return found;
  };
  const later = <T>(answer: () => T): Promise<T> => Promise.resolve().then(answer);

  return {
    signInAs(orgId) {
      current = orgId === null ? null : (accounts.find((a) => a.orgId === orgId) ?? null);
    },
    setGlobalSwitch(state) {
      globalState = state;
    },
    listApiKeys: (cursor = "0") =>
      later(() => {
        if (!/^[0-9]+$/.test(cursor)) throw problem(400, "validation_failed");
        const all = account().keys;
        const end = Number(cursor) + pageSize;
        return {
          data: all.slice(Number(cursor), end),
          next_cursor: end < all.length ? String(end) : null,
        };
      }),
    createApiKey: (body) =>
      later(() => {
        const a = account();
        if (body.kind === "agent" && !AGENT_NAME.test(body.agent_name))
          throw problem(400, "validation_failed");
        // ADR-014 §2.1, as C2's route: the flag is on agent keys only and is only ever `true`.
        // Read untyped: the body is what a caller sent, not what the type promises.
        // `undefined` is absent, as it is once the body is serialised to JSON.
        const sent: Record<string, unknown> = body;
        if (sent.sandbox !== undefined && (sent.kind !== "agent" || sent.sandbox !== true))
          throw problem(400, "validation_failed");
        // ADR-005 §10: `trial` is a boolean, on an agent key only.
        if (sent.trial !== undefined && (sent.kind !== "agent" || typeof sent.trial !== "boolean"))
          throw problem(400, "validation_failed");
        // ADR-005 §10 item 5: a live key is not revoked and not expired.
        if (
          a.keys.filter(
            (k) =>
              k.revoked_at === null &&
              (k.expires_at == null || Date.parse(k.expires_at) > now().getTime()),
          ).length >= maxKeys
        )
          throw problem(409, "key_limit_reached");
        serial += 1;
        const tag = serial.toString(36).padStart(8, "0");
        const created: ApiKey = {
          id: `00000000-0000-4000-8000-${serial.toString(16).padStart(12, "0")}`,
          prefix: `lr_test_${tag}`,
          kind: body.kind,
          ...(body.kind === "agent"
            ? { agent_name: body.agent_name, sandbox: body.sandbox === true }
            : { user: a.user }),
          scopes: body.kind === "agent" ? AGENT_SCOPES : HUMAN_SCOPES,
          created_at: now().toISOString(),
          revoked_at: null,
          // ADR-005 §10: a trial agent key stops working 24 hours after it is made.
          expires_at:
            body.kind === "agent" && body.trial === true
              ? new Date(now().getTime() + 24 * 3600_000).toISOString()
              : null,
        };
        a.keys.push(created);
        // The secret exists in this answer only; the fake keeps the public part, like the server.
        return { ...created, key: `${created.prefix}_${"fake-secret-".repeat(4).slice(0, 42)}A` };
      }),
    revokeApiKey: (id) =>
      later(() => {
        const found = key(id);
        if (found.revoked_at !== null) return found;
        const revoked = { ...found, revoked_at: now().toISOString() };
        const a = account();
        a.keys[a.keys.indexOf(found)] = revoked;
        return revoked;
      }),
    getUsage: () =>
      later(() => {
        const { dailyLimit, usedToday } = account();
        const day = now().toISOString().slice(0, 10);
        const midnight = new Date(`${day}T00:00:00Z`);
        midnight.setUTCDate(midnight.getUTCDate() + 1);
        return {
          plan: "free",
          day,
          actions: {
            limit: dailyLimit,
            used: usedToday,
            remaining: Math.max(0, dailyLimit - usedToday),
            resets_at: midnight.toISOString(),
          },
        };
      }),
    getKillSwitch: () =>
      later((): KillSwitchStatus => {
        const rows = switches.get(account().orgId) ?? [];
        const latest = (of: (r: KillSwitchRecord) => boolean) => rows.filter(of).at(-1);
        const org = latest((r) => r.scope === "org");
        const keyIds = [
          ...new Set(rows.flatMap((r) => (r.api_key_id === null ? [] : [r.api_key_id]))),
        ];
        return {
          org: { state: org?.state ?? "off", since: org?.occurred_at ?? null },
          api_keys: keyIds.flatMap((id) => {
            const row = latest((r) => r.api_key_id === id);
            return row === undefined
              ? []
              : [{ api_key_id: id, state: row.state, since: row.occurred_at }];
          }),
          global: { state: globalState },
        };
      }),
    listAnomalyAlerts: () =>
      later(() => {
        const all = account().alerts ?? [];
        return { data: structuredClone(all.slice(0, 100)), more: all.length > 100 };
      }),
    getAnomalySettings: () => later(() => settingsOf(account().orgId)),
    setAnomalySettings: (body) =>
      later(() => {
        const a = account();
        if (!whole(body.spend_rate.threshold, 100) || !whole(body.failure_burst.threshold, 1000))
          throw problem(400, "validation_failed");
        anomaly.set(a.orgId, { body: structuredClone(body), at: now().toISOString() });
        return settingsOf(a.orgId);
      }),
    setKillSwitch: (body) =>
      later(() => {
        const a = account();
        if (!readable(body.reason)) throw problem(400, "validation_failed");
        if (body.scope === "api_key") key(body.api_key_id); // another org's key: the generic 404
        const row: KillSwitchRecord = {
          scope: body.scope,
          api_key_id: body.scope === "api_key" ? body.api_key_id : null,
          state: body.state,
          reason: body.reason,
          occurred_at: now().toISOString(),
        };
        switches.get(a.orgId)?.push(row);
        return row;
      }),
  };
}
