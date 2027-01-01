/**
 * What waits for an owner in the budgets of the workspace, and the owner's two decisions
 * (ADR-004d, api-spec §4.4a). Session only, CSRF from the client. Paths and shapes come from
 * `generated/openapi.ts`; the org and the person are never parameters (hard rule 2).
 */
import type { ApiClient } from "./api.js";
import { fillPath } from "./levyrail-api.js";
import type { components, paths } from "./generated/openapi.js";

export type OpenBudget = components["schemas"]["OpenBudget"];
export type BudgetBlock = OpenBudget["blocks"][number];
export type HeldCost = OpenBudget["held"][number];
export type SettleRequest = components["schemas"]["SettleHeldCostRequest"];
export type SettleResponse = components["schemas"]["SettleHeldCostResponse"];
export type ClearResponse = components["schemas"]["ClearBudgetBlockResponse"];

export interface BudgetDecisionsApi {
  /** Every block in force, and one page of the held costs, oldest first. */
  getOpenBudget(cursor?: string): Promise<OpenBudget>;
  settleHeldCost(operationId: string, body: SettleRequest): Promise<SettleResponse>;
  clearBudgetBlock(blockId: string, body: { note: string }): Promise<ClearResponse>;
}

/** A path template that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

export function createBudgetDecisionsApi(client: ApiClient): BudgetDecisionsApi {
  return {
    getOpenBudget: (cursor) =>
      client.request(
        "GET",
        cursor === undefined
          ? route("/v1/budget/open")
          : `${route("/v1/budget/open")}?${new URLSearchParams({ cursor }).toString()}`,
      ),
    settleHeldCost: (operation_id, body) =>
      client.request(
        "POST",
        fillPath(route("/v1/budget/held/{operation_id}/settle"), { operation_id }),
        body,
      ),
    clearBudgetBlock: (block_id, body) =>
      client.request(
        "POST",
        fillPath(route("/v1/budget/blocks/{block_id}/clear"), { block_id }),
        body,
      ),
  };
}
