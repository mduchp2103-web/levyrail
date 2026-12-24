// Shared fixture for tests that need delegated actions as the product writes them: every
// action has its `model_operations` row of kind `action` and its budget hold (founder decision
// of 4/12, issue #278: a new test never inserts a bare delegated action).
import {
  type Db,
  type ExecutionReportInput,
  actions,
  apiKeys,
  budgets,
  costReservations,
  issueExecutionToken,
  modelOperations,
  people,
  reportExecutionResult,
  users,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, authorize, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import type { FreshPostgres } from "./pg.js";

const HOUR = 3_600_000;
let serial = 0;

export interface DelegatedTenant extends Tenant {
  budget: string;
  /** Two agent keys of the tenant's agent. */
  keys: [string, string];
}

/** A client org with its site, agent, user, one USD budget and two agent keys. */
export async function delegatedTenant(
  pgx: FreshPostgres,
  name: string,
  limitMicros: bigint,
  // `personOwner`: the returned `user` is a second user of the org that has a person (a user without
  // one reads as `viewer`, 0109). Off by default: the org keeps exactly the one user it always had.
  options: { personOwner?: boolean } = {},
): Promise<DelegatedTenant> {
  const org = await createOrg(pgx.admin, name);
  const made = await withOrg(pgx.app, org, (tx) => tenant(tx, name, 1, org));
  let t = made;
  if (options.personOwner === true) {
    const [person] = await pgx.admin
      .insert(people)
      .values({ email: `approver-${hex(`${name}:${org}`).slice(0, 12)}@example.com` })
      .returning({ id: people.id });
    const [owner] = await pgx.admin
      .insert(users)
      .values({ orgId: org, displayName: "Approver", personId: person?.id ?? "" })
      .returning({ id: users.id });
    t = { ...made, user: owner?.id ?? made.user };
  }
  const [b] = await pgx.admin
    .insert(budgets)
    .values({ orgId: org, currency: "USD", limitMicros })
    .returning();
  const keys: string[] = [];
  for (let i = 0; i < 2; i++) {
    const tag = (++serial).toString(16).padStart(8, "0");
    const [row] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: org,
        prefix: `lr_test_${tag}`,
        secretHash: hex(`delegated:${tag}`),
        scopes: ["actions:write"],
        agentId: t.agent,
      })
      .returning({ id: apiKeys.id });
    keys.push(row?.id ?? "");
  }
  return { ...t, budget: b?.id ?? "", keys: [keys[0] ?? "", keys[1] ?? ""] };
}

export interface StartedAction {
  org: string;
  key: string;
  action: string;
  op: string;
  tokenId: string;
  tokenHash: string;
}

/**
 * A delegated action proposed with `key`, approved, with its operation, its hold of `cap`
 * micro-units on the tenant's budget and its execution token (execution DISPATCHING, hold
 * PENDING). `token: false` stops before the token (execution NOT_STARTED, hold RESERVED).
 */
export async function startDelegated(
  app: Db,
  t: DelegatedTenant,
  key: string,
  o: { cap?: bigint; token?: boolean; plan?: string[]; sandbox?: boolean; type?: string } = {},
): Promise<StartedAction> {
  const name = `d${String(++serial)}`;
  const cap = o.cap ?? 1_000n;
  const h = await withOrg(app, t.org, async (tx) => {
    const [a] = await tx
      .insert(actions)
      .values({
        orgId: t.org,
        type: o.type ?? "http.request",
        agentId: t.agent,
        apiKeyId: key,
        idempotencyKey: name,
        fingerprint: hex(name),
        targetKind: "generic",
        executionMode: "delegated",
        ...(o.plan === undefined ? {} : { plannedChecks: o.plan }),
        // ADR-014: `key` is then a sandbox key and `t.budget` the org's sandbox budget.
        ...(o.sandbox === true ? { sandbox: true } : {}),
        snapshotSchema: "levyrail.action.v1",
        snapshotHash: hex(`snap:${name}`),
        expiresAt: new Date(T0.getTime() + HOUR),
      })
      .returning();
    if (a === undefined) throw new Error("no action");
    const [op] = await tx
      .insert(modelOperations)
      .values({ orgId: t.org, kind: "action", actionId: a.id, currency: "USD", costCapMicros: cap })
      .returning();
    await tx.insert(costReservations).values({
      orgId: t.org,
      budgetId: t.budget,
      operationId: op?.id ?? "",
      amountMicros: cap,
      expiresAt: new Date(Date.now() + HOUR),
    });
    await authorize(tx, t, a);
    return { action: a.id, op: op?.id ?? "" };
  });
  const tokenId = crypto.randomUUID();
  const tokenHash = hex(`token:${name}`);
  if (o.token !== false)
    await withOrg(app, t.org, (tx) =>
      issueExecutionToken(tx, {
        actionId: h.action,
        tokenId,
        apiKeyId: key,
        kid: "k1",
        tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${name}`,
      }),
    );
  return { org: t.org, key, ...h, tokenId, tokenHash };
}

/** The agent's result report for a started action (cost unknown unless given). */
export const reportDelegated = (
  app: Db,
  s: StartedAction,
  outcome: ExecutionReportInput["outcome"],
  cost: ExecutionReportInput["cost"] = { state: "unknown" },
) =>
  withOrg(app, s.org, (tx) =>
    reportExecutionResult(tx, {
      actionId: s.action,
      tokenId: s.tokenId,
      tokenHash: s.tokenHash,
      apiKeyId: s.key,
      outcome,
      externalActionId: null,
      cost,
      idempotencyKey: `report:${s.action}`,
      fingerprint: hex(`body:${s.action}`),
    }),
  );
