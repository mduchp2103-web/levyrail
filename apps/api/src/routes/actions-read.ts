// Action control routes, read side (docs/lev-002/api-spec.md §2.3, §2.4, §4).
import type { ActionStatusResponse } from "@levyrail/contracts";
import {
  type VerifiedApiKey,
  cmsPostTarget,
  findOwnedAction,
  withOrg,
  withOrgSnapshot,
} from "@levyrail/db";
import type { Hono } from "hono";
import { type Env, requireScope } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { buildReceipt } from "../receipt-json.js";
import { notFound } from "./actions.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Agent keys see their own actions, human keys every action of their org (§1.4). */
const principalOf = (key: VerifiedApiKey) =>
  key.agentId !== undefined
    ? { orgId: key.orgId, agentId: key.agentId }
    : key.userId !== undefined
      ? { orgId: key.orgId, userId: key.userId }
      : null;

export function registerActionReadRoutes(app: Hono<Env>, deps: ApiDeps): void {
  const currency = deps.costCurrency ?? "USD";

  app.get("/v1/actions/:id", requireScope(deps, "actions:read"), async (c) => {
    const key = c.get("auth");
    const id = c.req.param("id");
    const principal = principalOf(key);
    if (principal === null || !UUID.test(id)) return notFound();
    const a = await withOrg(deps.db, key.orgId, (tx) => findOwnedAction(tx, principal, id));
    // The status of a generic action comes with the delegated routes (ADR-007 §2.2); until
    // then it gets the same generic 404.
    const target = a === undefined ? null : cmsPostTarget(a);
    if (a === undefined || target === null) return notFound();
    const out: ActionStatusResponse = {
      action_id: a.id,
      workflow_id: target.workflowId,
      type: a.type,
      site_id: target.siteId,
      post_id: target.postId,
      status: {
        authorization: a.authorizationStatus,
        execution: a.executionStatus,
        verification: a.verificationStatus,
      },
      snapshot_hash: a.snapshotHash,
      expires_at: a.expiresAt.toISOString(),
      closed_at: a.closedAt === null ? null : a.closedAt.toISOString(),
    };
    return c.json(out, 200);
  });

  app.get("/v1/actions/:id/receipt", requireScope(deps, "receipts:read"), async (c) => {
    const key = c.get("auth");
    const id = c.req.param("id");
    const principal = principalOf(key);
    if (principal === null || !UUID.test(id)) return notFound();
    // One read-only REPEATABLE READ snapshot for the ownership check and every receipt read.
    const receipt = await withOrgSnapshot(deps.db, key.orgId, async (tx) => {
      const owned = await findOwnedAction(tx, principal, id);
      return owned === undefined || cmsPostTarget(owned) === null
        ? null
        : buildReceipt(tx, key.orgId, id, currency);
    });
    return receipt === null ? notFound() : c.json(receipt, 200);
  });
}
