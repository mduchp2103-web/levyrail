// ADR-004d §2.2 (docs/api-spec-v1.md §4.4a): what waits for the owner, and the owner's two decisions:
//   GET /v1/budget/open, POST /v1/budget/held/{operation_id}/settle, POST /v1/budget/blocks/{block_id}/clear
// A signed-in person with the role `owner`, never a key. Org and user come from the session (hard rule
// 2). The database functions check the role again and write the change with its event in one
// transaction (hard rule 3); what they refuse is answered from their code, never from their text.
import { normalizeText } from "@levyrail/contracts";
import {
  ClearBudgetBlockRequest,
  ClearedBudgetBlock,
  ListOpenBudgetQuery,
  OpenBudget,
  SettleHeldCostRequest,
  SettledHeldCost,
} from "@levyrail/contracts/api";
import {
  type HeldCost,
  SettlementError,
  type StoredSettlement,
  clearBudgetBlock,
  heldCosts,
  openBudgetBlocks,
  settleUnknown,
  storedSettlement,
  withOrg,
  withOrgSnapshot,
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NO_STORE = { "Cache-Control": "no-store" } as const;
const DEFAULT_LIMIT = 25;

type Place = Pick<HeldCost, "since" | "operationId">;
const CursorBody = z.tuple([
  z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
  z.uuid(),
]);
/** A date of the calendar, as PostgreSQL reads it: no 30 February and no year 0000. */
const isDate = (at: string): boolean => {
  const ms = Date.parse(at);
  return (
    !Number.isNaN(ms) &&
    !at.startsWith("0000") &&
    new Date(ms).toISOString().slice(0, 23) === at.slice(0, 23)
  );
};
const encodeCursor = (p: Place): string =>
  Buffer.from(JSON.stringify([p.since, p.operationId])).toString("base64url");
function decodeCursor(raw: string): Place | null {
  try {
    const parsed = CursorBody.safeParse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
    if (!parsed.success || !isDate(parsed.data[0])) return null;
    return { since: parsed.data[0], operationId: parsed.data[1] };
  } catch {
    return null;
  }
}

const known = (micros: bigint | null, currency: string) =>
  micros === null ? null : { amount_micros: micros.toString(), currency };

const settledBody = (operationId: string, s: StoredSettlement): SettledHeldCost =>
  SettledHeldCost.parse({
    operation_id: operationId,
    decision: s.decision,
    cost_status: s.status,
    metered: known(s.meteredMicros, s.currency),
    note: s.note,
    settled_at: s.settledAt.toISOString(),
  });

/** What `read` gives, or the `503` of a busy database. */
async function orBusy<T>(c: Context<Env>, read: () => Promise<T>): Promise<T | Response> {
  try {
    return await read();
  } catch (e) {
    if (databaseBusy(e)) return busyAnswer(c);
    throw e;
  }
}

export function registerBudgetOpenRoutes(app: Hono<Env>, deps: ApiDeps): void {
  /** The signed-in owner, or the answer that refuses the caller; before the body (spec §6.3b). */
  const owner = async (c: Context<Env>, csrf: boolean) => {
    const state = await signedInPerson(c, deps, { csrf });
    if (state instanceof Response) return state;
    return requireRole(c, state.session.role, "owner") ?? state.session;
  };
  /** The database read the role again: it changed since the session was read. */
  const notOwner = (c: Context<Env>) =>
    problemResponse(c, "insufficient_role", { required_role: "owner" });

  app.get("/v1/budget/open", async (c) => {
    const session = await owner(c, false);
    if (session instanceof Response) return session;
    if (Object.values(c.req.queries()).some((v) => v.length !== 1))
      return problemResponse(c, "validation_failed", { detail: "a query parameter is repeated" });
    const q = ListOpenBudgetQuery.safeParse(c.req.query());
    if (!q.success)
      return problemResponse(c, "validation_failed", {
        detail: "limit is 1 to 100, cursor is a next_cursor, and nothing else is taken",
      });
    const after = q.data.cursor === undefined ? undefined : decodeCursor(q.data.cursor);
    if (after === null)
      return problemResponse(c, "validation_failed", { detail: "invalid cursor" });
    const limit = q.data.limit === undefined ? DEFAULT_LIMIT : Number(q.data.limit);
    const read = await orBusy(c, () =>
      withOrgSnapshot(deps.db, session.orgId, async (tx) => ({
        blocks: await openBudgetBlocks(tx),
        // One row more than asked tells whether another page exists.
        held: await heldCosts(tx, { limit: limit + 1, after }),
      })),
    );
    if (read instanceof Response) return read;
    const { blocks, held } = read;
    const page = held.slice(0, limit);
    const last = page.at(-1);
    // The answer must match its contract: a mismatch is an error, never a wrong body.
    const body = OpenBudget.parse({
      blocks: blocks.map((b) => ({
        block_id: b.blockId,
        currency: b.currency,
        sandbox: b.sandbox,
        since: b.since.toISOString(),
        reason: b.reason,
        operation_id: b.operationId,
        action_id: b.actionId,
      })),
      held: {
        data: page.map((h) => ({
          operation_id: h.operationId,
          action_id: h.actionId,
          action_type: h.actionType,
          currency: h.currency,
          sandbox: h.sandbox,
          held_micros: h.heldMicros.toString(),
          metered: known(h.meteredMicros, h.currency),
          since: new Date(h.since).toISOString(),
          reason: h.reason,
        })),
        next_cursor: held.length > limit && last !== undefined ? encodeCursor(last) : null,
      },
    });
    return c.json(body, 200, NO_STORE);
  });

  app.post("/v1/budget/held/:operation_id/settle", async (c) => {
    const session = await owner(c, true);
    if (session instanceof Response) return session;
    const body = await parseBody(c, SettleHeldCostRequest);
    if (body instanceof Response) return body;
    const operationId = c.req.param("operation_id");
    if (!UUID.test(operationId)) return notFound();
    const { orgId, userId } = session;
    // The stored text is the normalised one, as the contract counts it (spec §4.7).
    const ask = { operationId, userId, decision: body.decision, note: normalizeText(body.note) };
    try {
      const done = await withOrg(deps.db, orgId, async (tx) => {
        await settleUnknown(tx, ask);
        return storedSettlement(tx, operationId);
      });
      if (done === null) throw new Error("a settled cost has no stored decision");
      return c.json(settledBody(operationId, done), 200, NO_STORE);
    } catch (e) {
      if (databaseBusy(e)) return busyAnswer(c);
      if (!(e instanceof SettlementError)) throw e;
      if (e.code === "operation_not_found") return notFound();
      if (e.code === "not_owner") return notOwner(c);
      if (e.code === "outcome_not_unknown") return problemResponse(c, "execution_open");
      if (e.code !== "hold_not_pending") throw e;
    }
    // Settled already, and that transaction is over: the same decision is the stored answer.
    const stored = await orBusy(c, () =>
      withOrg(deps.db, orgId, (tx) => storedSettlement(tx, operationId)),
    );
    if (stored instanceof Response) return stored;
    return stored?.decision === body.decision
      ? c.json(settledBody(operationId, stored), 200, NO_STORE)
      : problemResponse(c, "cost_already_settled");
  });

  app.post("/v1/budget/blocks/:block_id/clear", async (c) => {
    const session = await owner(c, true);
    if (session instanceof Response) return session;
    const body = await parseBody(c, ClearBudgetBlockRequest);
    if (body instanceof Response) return body;
    const blockId = c.req.param("block_id");
    if (!UUID.test(blockId)) return notFound();
    const { orgId, userId } = session;
    try {
      const done = await withOrg(deps.db, orgId, (tx) =>
        clearBudgetBlock(tx, { blockId, userId, note: normalizeText(body.note) }),
      );
      const answer = ClearedBudgetBlock.parse({
        block_id: done.blockId,
        note: done.note,
        cleared_at: done.clearedAt.toISOString(),
        budget_open: done.budgetOpen,
      });
      return c.json(answer, 200, NO_STORE);
    } catch (e) {
      if (databaseBusy(e)) return busyAnswer(c);
      if (!(e instanceof SettlementError)) throw e;
      if (e.code === "block_not_found") return notFound();
      if (e.code === "not_owner") return notOwner(c);
      throw e;
    }
  });
}
