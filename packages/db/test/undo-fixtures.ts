// Shared fixtures of the undo tests (ADR-020 §5): tenants with two sites, two users and two keys,
// cms_post originals brought to a given execution state, and delegated actions as the product
// writes them. Used by undo-columns (0144) and undo-original (0145).
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  type Db,
  actionEvents,
  actions,
  apiKeys,
  budgets,
  cmsSites,
  costReservations,
  issueExecutionToken,
  modelOperations,
  reportExecutionResult,
  users,
  withOrg,
} from "../src/index.js";
import { T0, action, authorize, hex, queue, tenant, workflow } from "./action-fixtures.js";
import type { DelegatedTenant } from "./delegated-fixtures.js";
import { createOrg } from "./fixtures.js";
import type { FreshPostgres } from "./pg.js";

export const HOUR = 3_600_000;

export type Action = typeof actions.$inferSelect;
export interface UndoTenant extends DelegatedTenant {
  /** The tenant's second site, with no draft. */
  site2: string;
  /** A second user of the org. */
  user2: string;
}

export const CROSS = (col: string) =>
  new RegExp(`cross-tenant reference: ${col} belongs to another`);

/** The undo fixtures over the database `env()` returns (called lazily, after beforeAll). */
export const undoFixtures = (env: () => FreshPostgres) => {
  let n = 0;
  const key = (p: string) => `${p}${String(++n)}`;

  /** An org with an agent, two users, two sites (12 drafts on the first), a budget and two keys. */
  const undoTenant = async (name: string): Promise<UndoTenant> => {
    const pgx = env();
    const org = await createOrg(pgx.admin, name);
    const t = await withOrg(pgx.app, org, (tx) => tenant(tx, name, 12, org));
    const [b] = await pgx.admin
      .insert(budgets)
      .values({ orgId: org, currency: "USD", limitMicros: 1_000_000_000_000n })
      .returning();
    const keys: string[] = [];
    for (let i = 0; i < 2; i++) {
      const tag = randomBytes(4).toString("hex");
      const [row] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: org,
          prefix: `lr_test_${tag}`,
          secretHash: hex(`undo:${tag}`),
          scopes: ["actions:write"],
          agentId: t.agent,
        })
        .returning({ id: apiKeys.id });
      keys.push(row?.id ?? "");
    }
    const [s2] = await pgx.admin
      .insert(cmsSites)
      .values({
        orgId: org,
        kind: "wordpress",
        baseUrl: `https://${name.toLowerCase()}-2.example`,
        credentialRef: "WP_DEMO",
      })
      .returning();
    const [u2] = await pgx.admin
      .insert(users)
      .values({ orgId: org, displayName: "Second" })
      .returning();
    return {
      ...t,
      budget: b?.id ?? "",
      keys: [keys[0] ?? "", keys[1] ?? ""],
      site2: s2?.id ?? "",
      user2: u2?.id ?? "",
    };
  };

  const read = async (id: string): Promise<Action> => {
    const [a] = await env().admin.select().from(actions).where(eq(actions.id, id));
    if (a === undefined) throw new Error("action not found");
    return a;
  };
  const event = (t: UndoTenant, actionId: string, axis: string, from: string, to: string) =>
    withOrg(env().app, t.org, (tx) =>
      tx.insert(actionEvents).values({
        orgId: t.org,
        actionId,
        axis,
        fromStatus: from,
        toStatus: to,
        actorKind: "system",
        source: "dispatch",
        occurredAt: T0,
      }),
    );

  /** A managed cms_post action of `t` on its first site, brought to `end`. */
  const cmsOriginal = async (
    t: UndoTenant,
    end: "NOT_STARTED" | "QUEUED" | "DISPATCHING" | "SUCCEEDED" | "FAILED" | "UNKNOWN",
  ): Promise<Action> => {
    const a = await withOrg(env().app, t.org, async (tx) => {
      const k = key("c");
      return action(tx, t, await workflow(tx, t, k), k);
    });
    if (end === "NOT_STARTED") return read(a.id);
    await withOrg(env().app, t.org, async (tx) => {
      await authorize(tx, t, a);
      await queue(tx, t, a);
    });
    if (end === "QUEUED") return read(a.id);
    await event(t, a.id, "execution", "QUEUED", "DISPATCHING");
    if (end !== "DISPATCHING") await event(t, a.id, "execution", "DISPATCHING", end);
    return read(a.id);
  };

  /** A managed cms_post undo row of `o`: the original's workflow, site, post and digest. */
  const cmsUndoValues = (
    t: UndoTenant,
    o: Action,
    over: Partial<typeof actions.$inferInsert> = {},
  ) => {
    const k = key("u");
    return {
      orgId: t.org,
      workflowId: o.workflowId,
      type: "cms.unpublish_post",
      agentId: o.agentId,
      apiKeyId: o.apiKeyId,
      idempotencyKey: k,
      fingerprint: hex(k),
      siteId: o.siteId,
      postId: o.postId,
      draftVersion: "2027-03-04T09:30:00",
      sourceDraftDigest: o.sourceDraftDigest,
      snapshotSchema: "levyrail.cms_unpublish.v1",
      snapshotHash: hex(`snap:${k}`),
      expiresAt: new Date(T0.getTime() + HOUR),
      undoesActionId: o.id,
      ...over,
    };
  };
  const cmsUndo = async (
    t: UndoTenant,
    o: Action,
    over: Partial<typeof actions.$inferInsert> = {},
  ): Promise<Action> => {
    const [u] = await withOrg(env().app, t.org, (tx) =>
      tx
        .insert(actions)
        .values(cmsUndoValues(t, o, over))
        .returning(),
    );
    if (u === undefined) throw new Error("no undo");
    return u;
  };

  /** The rows of a delegated generic action: the action, its operation and its hold. */
  const insertDelegated = async (
    tx: Db,
    t: UndoTenant,
    k: string,
    over: Partial<typeof actions.$inferInsert> = {},
  ): Promise<Action> => {
    const [row] = await tx
      .insert(actions)
      .values({
        orgId: t.org,
        type: "http.request",
        agentId: t.agent,
        apiKeyId: t.keys[0],
        idempotencyKey: k,
        fingerprint: hex(k),
        targetKind: "generic",
        executionMode: "delegated",
        snapshotSchema: "levyrail.action.v1",
        snapshotHash: hex(`snap:${k}`),
        expiresAt: new Date(T0.getTime() + HOUR),
        ...over,
      })
      .returning();
    if (row === undefined) throw new Error("no action");
    const [op] = await tx
      .insert(modelOperations)
      .values({
        orgId: t.org,
        kind: "action",
        actionId: row.id,
        currency: "USD",
        costCapMicros: 1_000n,
      })
      .returning();
    await tx.insert(costReservations).values({
      orgId: t.org,
      budgetId: t.budget,
      operationId: op?.id ?? "",
      amountMicros: 1_000n,
      expiresAt: new Date(Date.now() + HOUR),
    });
    return row;
  };

  /**
   * A delegated generic action of `t` as the product writes it (its operation and hold), proposed
   * with `t.keys[0]` unless `over` says otherwise, left PENDING or brought through its token and
   * a result report to `end`.
   */
  const delegated = async (
    t: UndoTenant,
    over: Partial<typeof actions.$inferInsert> = {},
    end: "PENDING" | "succeeded" | "failed" | "unknown" = "PENDING",
  ): Promise<Action> => {
    const app = env().app;
    const k = key("d");
    const a = await withOrg(app, t.org, (tx) => insertDelegated(tx, t, k, over));
    const apiKeyId = a.apiKeyId ?? "";
    if (end === "PENDING") return a;
    const tokenId = crypto.randomUUID();
    const tokenHash = hex(`token:${k}`);
    await withOrg(app, t.org, async (tx) => {
      await authorize(tx, t, a);
      await issueExecutionToken(tx, {
        actionId: a.id,
        tokenId,
        apiKeyId,
        kid: "k1",
        tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${k}`,
      });
    });
    await withOrg(app, t.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: a.id,
        tokenId,
        tokenHash,
        apiKeyId,
        outcome: end,
        externalActionId: null,
        cost: { state: "unknown" },
        idempotencyKey: `report:${a.id}`,
        fingerprint: hex(`body:${a.id}`),
      }),
    );
    return read(a.id);
  };

  return {
    key,
    undoTenant,
    read,
    event,
    cmsOriginal,
    cmsUndoValues,
    cmsUndo,
    insertDelegated,
    delegated,
  };
};
