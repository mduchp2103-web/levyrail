/**
 * Anomaly alerts and their settings (LEV-019, docs/debut/f4-anomaly-web-spec.md, api-spec §4.6a).
 * A person reads and saves them; an agent key is refused on all three routes.
 */
import { ApiProblem, type ApiClient, isDefiniteRefusal } from "./api.js";
import type { components, paths } from "./generated/openapi.js";

type Schemas = components["schemas"];
export type AnomalyAlertList = Schemas["AnomalyAlertList"];
export type AnomalyAlert = AnomalyAlertList["data"][number];
export type AnomalySettings = Schemas["AnomalySettings"];
export type SetAnomalySettings = Schemas["SetAnomalySettingsRequest"];

export interface AnomalyApi {
  /** Newest first, at most 100; `more` says older alerts exist. */
  listAnomalyAlerts(): Promise<AnomalyAlertList>;
  /** The effective values, defaults applied, with `source` per rule. */
  getAnomalySettings(): Promise<AnomalySettings>;
  /** The whole object; the last save wins (the contract has no version). */
  setAnomalySettings(body: SetAnomalySettings): Promise<AnomalySettings>;
}

/** A path template that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

export function createAnomalyApi(client: ApiClient): AnomalyApi {
  return {
    listAnomalyAlerts: () => client.request("GET", route("/v1/anomaly/alerts")),
    getAnomalySettings: () => client.request("GET", route("/v1/anomaly/settings")),
    setAnomalySettings: (body) => client.request("PUT", route("/v1/anomaly/settings"), body),
  };
}

/**
 * True when the server said the settings were not saved: a 4xx refusal, or the `503
 * service_unavailable` of api-spec §4.6a (the save waited for a lock and changed nothing). Any
 * other 5xx, a timeout or no answer says nothing about the outcome. The switch screen keeps
 * `isDefiniteRefusal` alone.
 */
export function isSettingsRefusal(err: unknown): err is ApiProblem {
  return (
    isDefiniteRefusal(err) ||
    (err instanceof ApiProblem &&
      err.problem.status === 503 &&
      err.problem.code === "service_unavailable")
  );
}

export type ThresholdKind = "percent" | "count";
const DIGITS = /^[1-9][0-9]{0,3}$/;

/**
 * A threshold as typed: ASCII digits only, no sign, point, exponent, space or leading zero, then
 * in range (1–100 for a percentage, 1–1000 for a count). The integer is built from the matched
 * digits; the text never goes through `Number` or `parseFloat`.
 */
export function parseThreshold(
  text: string,
  kind: ThresholdKind,
): { readonly whole: number } | { readonly reason: string } {
  const max = kind === "percent" ? 100 : 1000;
  const what =
    kind === "percent" ? "a whole percentage from 1 to 100" : "a whole number from 1 to 1000";
  if (!DIGITS.test(text)) return { reason: `Write ${what}, digits only.` };
  let whole = 0;
  for (const d of text) whole = whole * 10 + (d.charCodeAt(0) - 48);
  if (whole > max) return { reason: `Write ${what}.` };
  return { whole };
}
