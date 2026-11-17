import type { FetchAttempt } from "./store.js";

export type HealthState = "ok" | "failing" | "unreachable" | "stale";

export const STALE_AFTER_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface SourceHealth {
  state: HealthState;
  consecutiveFailures: number;
  lastSuccessAt?: string;
  lastError?: string;
}

/**
 * - unreachable: 3 or more failures in a row
 * - stale: no successful snapshot in the last 30 days (or ever)
 * - failing: 1–2 failures in a row
 * - ok: otherwise
 */
export function computeHealth(attempts: readonly FetchAttempt[], now: Date): SourceHealth {
  const sorted = [...attempts].sort((a, b) => a.at.localeCompare(b.at));
  let consecutiveFailures = 0;
  for (let i = sorted.length - 1; i >= 0 && sorted[i]?.ok === false; i--) consecutiveFailures++;
  const lastSuccess = sorted.filter((a) => a.ok).at(-1);
  const lastError = sorted.filter((a) => !a.ok).at(-1)?.error;
  const stale =
    lastSuccess === undefined ||
    now.getTime() - Date.parse(lastSuccess.at) > STALE_AFTER_DAYS * DAY_MS;
  const state: HealthState =
    consecutiveFailures >= 3
      ? "unreachable"
      : stale
        ? "stale"
        : consecutiveFailures > 0
          ? "failing"
          : "ok";
  return {
    state,
    consecutiveFailures,
    ...(lastSuccess === undefined ? {} : { lastSuccessAt: lastSuccess.at }),
    ...(lastError === undefined ? {} : { lastError }),
  };
}
