// Action control routes, read side (docs/api-spec-v1.md §3.1, §3.2, §4.9): `ActionStatusV1` and
// `ActionReceiptV1`, each checked against its contract schema before it is sent.
import { ListActionsQuery, ListActionsResponse } from "@levyrail/contracts/api";
import {
  ActionCursorError,
  type VerifiedApiKey,
  findOwnedAction,
  listOwnedActions,
  readUndoLinks,
  withOrgSnapshot,
} from "@levyrail/db";
import type { Hono } from "hono";
import { type Env, requireScope } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { receiptAnchors } from "../receipt-anchors.js";
import { buildReceipt, statusOf } from "../receipt-json.js";
import { notFound } from "./actions.js";
import { agentPrincipal } from "./agent-principal.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Agent keys see their own actions, human keys every action of their org (§1.4). */
const principalOf = (key: VerifiedApiKey) =>
  key.agentId !== undefined
    ? agentPrincipal(key, key.agentId)
    : key.userId !== undefined
      ? { orgId: key.orgId, userId: key.userId }
      : null;

export function registerActionReadRoutes(app: Hono<Env>, deps: ApiDeps): void {
  const currency = deps.costCurrency ?? "USD";

  // The list (spec §4.8). The scope is the credential's: an agent key lists its own agent's
  // actions of its own kind, a person the org's. No query parameter names a tenant or an agent.
  app.get("/v1/actions", requireScope(deps, "actions:read"), async (c) => {
    const key = c.get("auth");
    const principal = principalOf(key);
    // As on the single read: a key of neither kind finds nothing.
    if (principal === null) return c.json({ data: [], next_cursor: null }, 200);
    const queries = c.req.queries();
    // A parameter given twice is not one of the forms §4.8 names.
    if (Object.values(queries).some((v) => v.length !== 1))
      return problemResponse(c, "validation_failed", { detail: "a query parameter is repeated" });
    const query = ListActionsQuery.safeParse(
      Object.fromEntries(Object.entries(queries).map(([k, v]) => [k, v[0]])),
    );
    if (!query.success)
      return problemResponse(c, "validation_failed", { detail: "invalid query parameter" });
    const q = query.data;
    try {
      // The rows and their live undos in one read-only snapshot (ADR-020 §3.6): at READ COMMITTED a
      // verification committed between the two reads could show an undo as `undone_by` while its
      // own row on the same page is still unverified.
      const { page, links } = await withOrgSnapshot(deps.db, key.orgId, async (tx) => {
        const page = await listOwnedActions(tx, principal, {
          limit: q.limit === undefined ? 25 : Number(q.limit),
          filters: {
            ...(q.authorization_status && { authorizationStatus: q.authorization_status }),
            ...(q.execution_status && { executionStatus: q.execution_status }),
            ...(q.verification_status && { verificationStatus: q.verification_status }),
            ...(q.type && { type: q.type }),
            ...(q.execution_mode && { executionMode: q.execution_mode }),
          },
          ...(q.cursor && { cursor: q.cursor }),
        });
        const links = await readUndoLinks(
          tx,
          key.orgId,
          page.rows.map((a) => a.id),
        );
        return { page, links };
      });
      const body: ListActionsResponse = ListActionsResponse.parse({
        data: page.rows.map((a) => statusOf(a, links.get(a.id))),
        next_cursor: page.nextCursor,
      });
      return c.json(body, 200);
    } catch (e) {
      if (e instanceof ActionCursorError)
        return problemResponse(c, "validation_failed", { detail: "invalid cursor" });
      throw e;
    }
  });

  app.get("/v1/actions/:id", requireScope(deps, "actions:read"), async (c) => {
    const key = c.get("auth");
    const id = c.req.param("id");
    const principal = principalOf(key);
    if (principal === null || !UUID.test(id)) return notFound();
    const found = await withOrgSnapshot(deps.db, key.orgId, async (tx) => {
      const a = await findOwnedAction(tx, principal, id);
      if (a === undefined) return undefined;
      // Its live undo, read in the same snapshot (ADR-020 §3.6).
      return { a, link: (await readUndoLinks(tx, key.orgId, [a.id])).get(a.id) };
    });
    // One shape for a CMS and a generic target (docs/lev-012/spec-generic-read.md).
    if (found === undefined) return notFound();
    return c.json(statusOf(found.a, found.link), 200);
  });

  app.get("/v1/actions/:id/receipt", requireScope(deps, "receipts:read"), async (c) => {
    const key = c.get("auth");
    const id = c.req.param("id");
    const principal = principalOf(key);
    if (principal === null || !UUID.test(id)) return notFound();
    // One read-only REPEATABLE READ snapshot for the ownership check and every receipt read.
    const receipt = await withOrgSnapshot(deps.db, key.orgId, async (tx) => {
      const owned = await findOwnedAction(tx, principal, id);
      if (owned === undefined) return null;
      const r = await buildReceipt(tx, key.orgId, id, currency, deps.receiptIssuer ?? null, () => {
        deps.logger?.error("receipt: the signing fields could not be read");
      });
      const anchors = await receiptAnchors(tx, id, r.signatures, "private", () => {
        deps.logger?.error("receipt: the anchors could not be read");
      });
      return { ...r, ...anchors };
    });
    return receipt === null ? notFound() : c.json(receipt, 200);
  });
}
