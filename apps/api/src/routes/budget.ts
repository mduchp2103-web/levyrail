// LEV-012 A5e (docs/api-spec-v1.md §4.4; ADR-007 §2.7): `GET /v1/budget`. What is left of the org's
// budget. The database does the reading (`readBudget`: one statement, one snapshot, the arithmetic of
// the reserve step); this file takes the query, prints the amounts as integer strings (hard rule 1)
// and checks the answer against the public contract. It holds nothing and writes nothing.
import { BudgetStatus } from "@levyrail/contracts/api";
import { readBudget, withOrg } from "@levyrail/db";
import type { Hono } from "hono";
import { type Env, requireScope } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { notFound } from "./actions.js";

const CURRENCY = /^[A-Z]{3}$/;

export function registerBudgetRoute(app: Hono<Env>, deps: ApiDeps): void {
  // Any key with actions:read, agent or human; the org is the credential's, never a parameter.
  app.get("/v1/budget", requireScope(deps, "actions:read"), async (c) => {
    const { orgId } = c.get("auth");
    const asked = c.req.queries("currency");
    if (asked !== undefined && (asked.length !== 1 || !CURRENCY.test(asked[0] ?? "")))
      return problemResponse(c, "validation_failed", {
        detail: "currency must be one 3-letter upper-case code",
      });
    const currency = asked?.[0];
    const reading = await withOrg(deps.db, orgId, (tx) => readBudget(tx, currency));
    if (reading === "currency_required")
      return problemResponse(c, "validation_failed", {
        detail: "the org has more than one budget: name the currency",
      });
    if (reading === "not_found") return notFound();
    const body = BudgetStatus.parse({
      budget_id: reading.budgetId,
      currency: reading.currency,
      period: {
        start: reading.periodStart.toISOString(),
        end: reading.periodEnd.toISOString(),
      },
      limit_micros: reading.limitMicros.toString(),
      spent_micros: reading.spentMicros.toString(),
      held_micros: reading.heldMicros.toString(),
      available_micros: reading.availableMicros.toString(),
      blocked: reading.blockedReason !== null,
      blocked_reason: reading.blockedReason,
    });
    return c.json(body, 200, { "Cache-Control": "no-store" });
  });
}
