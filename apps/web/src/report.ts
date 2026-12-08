/**
 * The month's report (docs/api-spec-v1.md §4.12; F3 spec §2, §4): counted by the database in one
 * snapshot, so the page adds nothing up. Path and answer come from `generated/openapi.ts`. Kept
 * apart from `LevyrailApi` so the screens that do not read it need no fake of it.
 */
import type { ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";

export type MonthlyReport = components["schemas"]["MonthlyReport"];
export type ReportRow = MonthlyReport["rows"][number];

export interface ReportApi {
  /** `month` is `YYYY-MM` (UTC); without it the API answers the current month. */
  getReport(month?: string): Promise<MonthlyReport>;
}

/** A path template that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

/** `YYYY-MM` with a real month, as the API accepts it. */
export const MONTH = /^[0-9]{4}-(0[1-9]|1[0-2])$/;

export function createReportApi(client: ApiClient): ReportApi {
  return {
    getReport: (month) =>
      client.request(
        "GET",
        month === undefined
          ? route("/v1/report")
          : `${route("/v1/report")}?${new URLSearchParams({ month }).toString()}`,
      ),
  };
}
