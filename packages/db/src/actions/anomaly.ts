// LEV-019 (docs/debut/f4-anomaly-kill-switch-spec.md; ADR-008 §2.5a): anomaly alerts and the
// automatic kill switch. The rules, the alert and the switch are the database's (migration
// 0058); this file only calls them and reads their rows.
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { withOrg } from "../tenancy.js";
import { ActionError } from "./errors.js";

const rowsOf = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};
const codeOf = (e: unknown): string | undefined => {
  for (let x: unknown = e; x instanceof Error; x = x.cause) {
    const c = (x as { code?: unknown }).code;
    if (typeof c === "string") return c;
  }
  return undefined;
};
const date = (v: string | Date): Date => (v instanceof Date ? v : new Date(v));

/** Longest wait of a scan for the locks of one switch, in milliseconds. */
export const ANOMALY_SCAN_WAIT_MS = 2_000;

export interface AnomalyScan {
  /** Alert rows written by this scan. */
  readonly alerts: number;
  /** Orgs whose evaluation raised: nothing of theirs was written; the others kept theirs. */
  readonly failedOrgs: readonly string[];
}

/**
 * The worker's tick (spec §6): one transaction, READ COMMITTED, no argument from anywhere. Every
 * org with recent activity is evaluated on the database clock, each in its own subtransaction; a
 * met rule writes one alert and, where the org allows it, turns a kill switch on.
 */
export async function scanAnomalies(
  db: Db,
  waitMs: number = ANOMALY_SCAN_WAIT_MS,
  /** When given, the database ends the whole scan after this long (`statement_timeout`). */
  statementMs?: number,
): Promise<AnomalyScan> {
  if (!Number.isFinite(waitMs)) throw new RangeError("anomaly scan: the wait is not a number");
  if (statementMs !== undefined && !Number.isFinite(statementMs))
    throw new RangeError("anomaly scan: the statement bound is not a number");
  const wait = Math.min(2_147_483_647, Math.max(1, Math.floor(waitMs)));
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('lock_timeout', ${String(wait)}, true)`);
    if (statementMs !== undefined) {
      const bound = Math.min(2_147_483_647, Math.max(1, Math.floor(statementMs)));
      await tx.execute(sql`select set_config('statement_timeout', ${String(bound)}, true)`);
    }
    const [r] = await rowsOf<{ alerts: number | string; failed: string[] }>(
      tx,
      sql`select alerts, failed_orgs::text[] as failed from scan_anomalies()`,
    );
    return { alerts: Number(r?.alerts ?? 0), failedOrgs: r?.failed ?? [] };
  });
}

export class AnomalySettingsInvalid extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnomalySettingsInvalid";
  }
}

/** The save could not take its lock in time: nothing was changed. */
export class AnomalySettingsBusy extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnomalySettingsBusy";
  }
}

export interface AnomalySettingsValues {
  readonly spendRate: {
    readonly enabled: boolean;
    /** Per cent of the monthly limit within 60 minutes, 1 to 100. */
    readonly threshold: number;
    readonly autoSwitch: boolean;
  };
  readonly failureBurst: {
    readonly enabled: boolean;
    /** Actions of one key ended FAILED or UNKNOWN within 15 minutes, 1 to 1000. */
    readonly threshold: number;
    readonly autoSwitch: boolean;
  };
  readonly overage: { readonly enabled: boolean };
}

export interface AnomalySettingsRead extends AnomalySettingsValues {
  /** `default`: the org never set anything; the values are the defaults of spec §8. */
  readonly source: "default" | "set";
  readonly updatedAt: Date | null;
}

/** The defaults of an org without a row: the column defaults of migration 0058 (spec §8). */
export const ANOMALY_DEFAULTS: AnomalySettingsValues = {
  spendRate: { enabled: true, threshold: 50, autoSwitch: false },
  failureBurst: { enabled: true, threshold: 5, autoSwitch: true },
  overage: { enabled: true },
};

interface SettingsRow {
  spend_rate_enabled: boolean;
  spend_rate_threshold: number;
  spend_rate_auto_switch: boolean;
  failure_burst_enabled: boolean;
  failure_burst_threshold: number;
  failure_burst_auto_switch: boolean;
  overage_enabled: boolean;
  updated_at: string | Date;
}
const settingsOf = (r: SettingsRow): AnomalySettingsRead => ({
  spendRate: {
    enabled: r.spend_rate_enabled,
    threshold: r.spend_rate_threshold,
    autoSwitch: r.spend_rate_auto_switch,
  },
  failureBurst: {
    enabled: r.failure_burst_enabled,
    threshold: r.failure_burst_threshold,
    autoSwitch: r.failure_burst_auto_switch,
  },
  overage: { enabled: r.overage_enabled },
  source: "set",
  updatedAt: date(r.updated_at),
});

/** The effective settings of the session's org (`withOrg`; never an argument). */
export async function readAnomalySettings(tx: Db): Promise<AnomalySettingsRead> {
  const [r] = await rowsOf<SettingsRow>(
    tx,
    sql`select spend_rate_enabled, spend_rate_threshold, spend_rate_auto_switch,
               failure_burst_enabled, failure_burst_threshold, failure_burst_auto_switch,
               overage_enabled, updated_at
          from anomaly_settings
         where org_id = nullif(current_setting('app.org_id', true), '')::uuid`,
  );
  return r === undefined
    ? { ...ANOMALY_DEFAULTS, source: "default", updatedAt: null }
    : settingsOf(r);
}

/**
 * Sets every value of the org's anomaly settings as `userId`, a user of `orgId` taken from the
 * credential (own transaction). A caller without a user of the org is `forbidden`: an agent key
 * can never weaken its own guard. A value out of range is {@link AnomalySettingsInvalid}.
 */
export async function setAnomalySettings(
  db: Db,
  orgId: string,
  input: AnomalySettingsValues & {
    readonly userId: string;
    /** Longest wait for a lock, in milliseconds; past it the save is {@link AnomalySettingsBusy}. */
    readonly waitMs?: number;
  },
): Promise<AnomalySettingsRead> {
  if (input.waitMs !== undefined && !(Number.isFinite(input.waitMs) && input.waitMs >= 1))
    throw new RangeError("anomaly settings: the wait is not a positive number");
  for (const n of [input.spendRate.threshold, input.failureBurst.threshold])
    if (!Number.isInteger(n))
      throw new AnomalySettingsInvalid("anomaly settings: a threshold is a whole number");
  try {
    return await withOrg(db, orgId, async (tx) => {
      if (input.waitMs !== undefined) {
        const wait = String(Math.min(2_147_483_647, Math.floor(input.waitMs)));
        await tx.execute(sql`select set_config('lock_timeout', ${wait}, true)`);
      }
      const [r] = await rowsOf<SettingsRow>(
        tx,
        sql`select * from set_anomaly_settings(${input.userId}::uuid,
              ${input.spendRate.enabled}, ${input.spendRate.threshold}::integer, ${input.spendRate.autoSwitch},
              ${input.failureBurst.enabled}, ${input.failureBurst.threshold}::integer, ${input.failureBurst.autoSwitch},
              ${input.overage.enabled})`,
      );
      if (r === undefined) throw new Error("set_anomaly_settings returned no row");
      return settingsOf(r);
    });
  } catch (e) {
    switch (codeOf(e)) {
      case "42501":
        throw new ActionError("forbidden", "anomaly settings: not a user of this organization");
      // Lock not available, a cancelled statement, a serialization failure or a deadlock: the
      // transaction rolled back, so nothing was changed and the caller may try again.
      case "55P03":
      case "57014":
      case "40001":
      case "40P01":
        throw new AnomalySettingsBusy("anomaly settings: the save could not complete");
      case "23514":
      case "22P02":
        throw new AnomalySettingsInvalid("anomaly settings: a value is out of range");
      default:
        throw e;
    }
  }
}

export interface AnomalyAlert {
  readonly id: string;
  readonly rule: string;
  /** The subject of `failure_burst`. */
  readonly apiKeyId: string | null;
  /** The subject of `spend_rate` and `overage`, with its currency. */
  readonly budgetId: string | null;
  readonly currency: string | null;
  readonly windowStart: Date;
  readonly windowEnd: Date;
  readonly observed: number;
  readonly threshold: number;
  /** `spend_rate` only; micro-units of `currency`. */
  readonly observedMicros: bigint | null;
  readonly limitMicros: bigint | null;
  /** The scope of the switch this alert turned on, or null when it turned none on. */
  readonly switchScope: "org" | "api_key" | null;
  readonly recordedAt: Date;
}

/** Most alerts one read returns. */
export const ANOMALY_ALERTS_MAX = 100;

/**
 * The alerts of the session's org (`withOrg`), newest first, at most `limit` (1 to 100);
 * `more` says older ones exist.
 */
export async function listAnomalyAlerts(
  tx: Db,
  limit: number = ANOMALY_ALERTS_MAX,
): Promise<{ alerts: AnomalyAlert[]; more: boolean }> {
  const n = Math.min(ANOMALY_ALERTS_MAX, Math.max(1, Math.floor(limit)));
  const rows = await rowsOf<{
    id: string;
    rule: string;
    api_key_id: string | null;
    budget_id: string | null;
    currency: string | null;
    window_start: string | Date;
    window_end: string | Date;
    observed: number;
    threshold: number;
    observed_micros: string | null;
    limit_micros: string | null;
    switch_scope: "org" | "api_key" | null;
    recorded_at: string | Date;
  }>(
    tx,
    sql`select a.id, a.rule, a.api_key_id, a.budget_id, b.currency, a.window_start, a.window_end,
               a.observed, a.threshold, a.observed_micros::text as observed_micros,
               a.limit_micros::text as limit_micros, a.switch_scope, a.recorded_at
          from anomaly_alerts a
          left join budgets b on b.id = a.budget_id
         where a.org_id = nullif(current_setting('app.org_id', true), '')::uuid
         order by a.recorded_at desc, a.id desc
         limit ${n + 1}`,
  );
  return {
    more: rows.length > n,
    alerts: rows.slice(0, n).map((r) => ({
      id: r.id,
      rule: r.rule,
      apiKeyId: r.api_key_id,
      budgetId: r.budget_id,
      currency: r.currency,
      windowStart: date(r.window_start),
      windowEnd: date(r.window_end),
      observed: r.observed,
      threshold: r.threshold,
      observedMicros: r.observed_micros === null ? null : BigInt(r.observed_micros),
      limitMicros: r.limit_micros === null ? null : BigInt(r.limit_micros),
      switchScope: r.switch_scope,
      recordedAt: date(r.recorded_at),
    })),
  };
}

export interface KillSwitchSetBy {
  readonly scope: "org" | "api_key";
  readonly apiKeyId: string | null;
  readonly state: "on" | "off";
  /** Who wrote the switch's latest row. Never a name, a label or a reason. */
  readonly setBy: "person" | "system" | "operator";
}

/** Who set each switch of `orgId`, an org the session can see (`kill_switch_set_by`). */
export async function readKillSwitchSetBy(tx: Db, orgId: string): Promise<KillSwitchSetBy[]> {
  const rows = await rowsOf<{
    scope: "org" | "api_key";
    api_key_id: string | null;
    state: "on" | "off";
    set_by: "person" | "system" | "operator";
  }>(tx, sql`select scope, api_key_id, state, set_by from kill_switch_set_by(${orgId}::uuid)`);
  return rows.map((r) => ({
    scope: r.scope,
    apiKeyId: r.api_key_id,
    state: r.state,
    setBy: r.set_by,
  }));
}

export interface KillSwitchRule {
  readonly scope: "org" | "api_key";
  readonly apiKeyId: string | null;
  /** The rule of the latest alert that turned this switch on. */
  readonly rule: string;
}

/**
 * For each switch of the session's org (`withOrg`) that an alert ever turned on: the rule of the
 * latest such alert. It names the rule of a switch only while {@link readKillSwitchSetBy} says
 * the system set it: the tenant cannot read the system's row itself (policy of 0042).
 */
export async function readKillSwitchRules(tx: Db): Promise<KillSwitchRule[]> {
  const rows = await rowsOf<{ scope: "org" | "api_key"; api_key_id: string | null; rule: string }>(
    tx,
    sql`select distinct on (a.switch_scope, k.api_key_id)
               a.switch_scope as scope, k.api_key_id, a.rule
          from anomaly_alerts a
          cross join lateral (
            select case a.switch_scope when 'api_key' then a.api_key_id end as api_key_id) k
         where a.org_id = nullif(current_setting('app.org_id', true), '')::uuid
           and a.switch_scope is not null
         order by a.switch_scope, k.api_key_id, a.recorded_at desc, a.id desc`,
  );
  return rows.map((r) => ({ scope: r.scope, apiKeyId: r.api_key_id, rule: r.rule }));
}
