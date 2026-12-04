/**
 * The budget of the workspace (api-spec §4.4, `GET /v1/budget`). The OpenAPI document carries it,
 * so path and answer come from `generated/openapi.ts`. Kept apart from `LevyrailApi` so the
 * screens that do not read a budget need no fake of it.
 */
import type { ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";

export type BudgetStatus = components["schemas"]["BudgetStatus"];

export interface BudgetApi {
  /**
   * One snapshot read; it holds nothing. With more than one budget in the workspace the API
   * wants the currency (`400 validation_failed` without it).
   */
  getBudget(currency?: string): Promise<BudgetStatus>;
}

/** A path template that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

export function createBudgetApi(client: ApiClient): BudgetApi {
  return {
    getBudget: (currency) =>
      client.request(
        "GET",
        currency === undefined
          ? route("/v1/budget")
          : `${route("/v1/budget")}?${new URLSearchParams({ currency }).toString()}`,
      ),
  };
}
