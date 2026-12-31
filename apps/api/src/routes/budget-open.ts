// ADR-004d §2.2 (docs/api-spec-v1.md §4.4a): what waits for an owner in the org's budgets, and the
// owner's two decisions. Session only: a person with the role `owner`; the org and the person come from
// the session (hard rule 2). The database checks the owner again and refuses an open execution itself.
// Nothing here is a cost read from a provider: an amount is what was held or what was reported.
import { type ProblemCode, normalizeText } from "@levyrail/contracts";
import {
  ClearBudgetBlockRequest,
  ClearBudgetBlockResponse,
  OpenBudget,
  OpenBudgetQuery,
  SettleHeldCostRequest,
  SettleHeldCostResponse,
} from "@levyrail/contracts/api";
import {
  type HeldCost,
  SettlementError,
  clearBudgetBlock,
  heldCosts,
  holdNotStarted,
  openBudgetBlocks,
  settleUnknown,
  storedSettlement,
  withOrg,
} from "@levyrail/db";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Env } from "../auth.js";
import { requireRole } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { notFound, parseBody } from "./actions.js";
import { busyAnswer, databaseBusy } from "./database-busy.js";
import { signedInPerson } from "./person-session.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_LIMIT = 25;

const CursorBody = z.tuple([
  // A real instant, to the microsecond: anything else would be an error of the database.
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)
    // `Date` rolls the 31st of February over and knows a year 0; PostgreSQL refuses both.
    .refine((s) => {
      const d = new Date(s);
      return (
        !s.startsWith("0000") &&
        !Number.isNaN(d.getTime()) &&
        d.toISOString().slice(0, 23) === s.slice(0, 23)
      );
    }),
  z.uuid(),
]);
type Place = Pick<HeldCost, "since" | "operationId">;
const encodeCursor = (h: Place): string =>
  Buffer.from(JSON.stringify([h.since, h.operationId])).toString("base64url");
function decodeCursor(raw: string): Place | null {
  try {
    const body = CursorBody.safeParse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
    return body.success ? { since: body.data[0], operationId: body.data[1] } : null;
  } catch {
    return null;
  }
}

/** The database's refusals as the codes of the contract. */
const REFUSED: Partial<Record<SettlementError["code"], ProblemCode>> = {
  outcome_not_unknown: "execution_open",
  hold_not_pending: "cost_already_settled",
};

/** What `run` gives, or the retryable `503` of a busy database: its one transaction wrote nothing. */
async function orBusy<T>(c: Context<Env>, run: () => Promise<T>): Promise<T | Response> {
  try {
    return await run();
  } catch (e) {
    if (databaseBusy(e)) return busyAnswer(c);
    throw e;
  }
}

export function registerBudgetOpenRoutes(app: Hono<Env>, deps: ApiDeps): void {
  app.get("/v1/budget/open", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: false });
    if (state instanceof Response) return state;
    const refused = requireRole(c, state.session.role, "owner");
    if (refused !== null) return refused;
    if (Object.values(c.req.queries()).some((v) => v.length !== 1))
      return problemResponse(c, "validation_failed", { detail: "a query parameter is repeated" });
    const q = OpenBudgetQuery.safeParse(c.req.query());
    if (!q.success)
      return problemResponse(c, "validation_failed", {
        detail: "unknown or invalid query parameter",
      });
    const after = q.data.cursor === undefined ? undefined : decodeCursor(q.data.cursor);
    if (after === null)
      return problemResponse(c, "validation_failed", { detail: "invalid cursor" });
    const limit = q.data.limit === undefined ? DEFAULT_LIMIT : Number(q.data.limit);
    const read = await orBusy(c, () =>
      withOrg(deps.db, state.session.orgId, async (tx) => ({
        blocks: await openBudgetBlocks(tx),
        // One more than asked says whether another page exists.
        held: await heldCosts(tx, { limit: limit + 1, after }),
      })),
    );
    if (read instanceof Response) return read;
    const { blocks, held } = read;
    const page = held.slice(0, limit);
    const last = page.at(-1);
    const body: OpenBudget = OpenBudget.parse({
      blocks: blocks.map((b) => ({
        block_id: b.blockId,
        currency: b.currency,
        sandbox: b.sandbox,
        since: b.since.toISOString(),
        reason: b.reason,
        operation_id: b.operationId,
        action_id: b.actionId,
      })),
      held: page.map((h) => ({
        operation_id: h.operationId,
        action_id: h.actionId,
        action_type: h.actionType,
        currency: h.currency,
        sandbox: h.sandbox,
        held_micros: h.heldMicros.toString(),
        metered:
          h.meteredMicros === null
            ? null
            : { amount_micros: h.meteredMicros.toString(), currency: h.currency },
        since: new Date(h.since).toISOString(),
        reason: h.reason,
      })),
      next_cursor: held.length > limit && last !== undefined ? encodeCursor(last) : null,
    });
    return c.json(body, 200, { "Cache-Control": "no-store" });
  });

  app.post("/v1/budget/held/:operation_id/settle", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    const { orgId, userId, role } = state.session;
    const refused = requireRole(c, role, "owner");
    if (refused !== null) return refused;
    const body = await parseBody(c, SettleHeldCostRequest);
    if (body instanceof Response) return body;
    const operationId = c.req.param("operation_id").toLowerCase();
    if (!UUID.test(operationId)) return notFound();
    const { decision } = body;
    let settled: SettlementError["code"] | null = null;
    try {
      await withOrg(deps.db, orgId, (tx) =>
        settleUnknown(tx, { operationId, userId, decision, note: normalizeText(body.note) }),
      );
    } catch (e) {
      if (databaseBusy(e)) return busyAnswer(c);
      if (!(e instanceof SettlementError)) throw e;
      settled = e.code;
    }
    if (settled === "operation_not_found") return notFound();
    if (settled === "not_owner")
      return problemResponse(c, "insufficient_role", { required_role: "owner" });
    // Settled before: the same decision is the stored answer, anything else is `409`.
    const stored =
      settled === null || settled === "hold_not_pending"
        ? await orBusy(c, () => withOrg(deps.db, orgId, (tx) => storedSettlement(tx, operationId)))
        : null;
    if (stored instanceof Response) return stored;
    if (stored?.decision !== decision) {
      // A hold whose call has not started is not settled: its cost is still to come.
      if (settled === "hold_not_pending" && stored === null) {
        const waiting = await orBusy(c, () =>
          withOrg(deps.db, orgId, (tx) => holdNotStarted(tx, operationId)),
        );
        if (waiting instanceof Response) return waiting;
        if (waiting) return problemResponse(c, "execution_open");
      }
      const code = settled === null ? undefined : REFUSED[settled];
      if (code === undefined) throw new Error(`budget settle: ${settled ?? "no stored decision"}`);
      return problemResponse(c, code);
    }
    const res: SettleHeldCostResponse = SettleHeldCostResponse.parse({
      operation_id: operationId,
      decision,
      cost_status: stored.costStatus === "RELEASED" ? "released" : "metered",
      note: stored.note,
      decided_at: stored.decidedAt.toISOString(),
      decided_by_user_id: stored.decidedByUserId,
    });
    return c.json(res, 200, { "Cache-Control": "no-store" });
  });

  app.post("/v1/budget/blocks/:block_id/clear", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    const { orgId, userId, role } = state.session;
    const refused = requireRole(c, role, "owner");
    if (refused !== null) return refused;
    const body = await parseBody(c, ClearBudgetBlockRequest);
    if (body instanceof Response) return body;
    const blockId = c.req.param("block_id").toLowerCase();
    if (!UUID.test(blockId)) return notFound();
    try {
      const cleared = await withOrg(deps.db, orgId, (tx) =>
        clearBudgetBlock(tx, { blockId, userId, note: normalizeText(body.note) }),
      );
      const res: ClearBudgetBlockResponse = ClearBudgetBlockResponse.parse({
        block_id: cleared.blockId,
        note: cleared.note,
        cleared_at: cleared.clearedAt.toISOString(),
        cleared_by_user_id: cleared.clearedByUserId,
        budget_open: cleared.budgetOpen,
      });
      return c.json(res, 200, { "Cache-Control": "no-store" });
    } catch (e) {
      if (databaseBusy(e)) return busyAnswer(c);
      if (e instanceof SettlementError && e.code === "block_not_found") return notFound();
      if (e instanceof SettlementError && e.code === "not_owner")
        return problemResponse(c, "insufficient_role", { required_role: "owner" });
      throw e;
    }
  });
}
