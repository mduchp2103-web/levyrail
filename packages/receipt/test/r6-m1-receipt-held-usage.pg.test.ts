// R6-M1 (round 6, medium; hard rule 7), the RELEASED half: since 0196 (C-4) an action operation
// can hold metered entries when an operator releases it with `not_charged` (one item of its
// report was held by another operation of the org, the others were metered). The receipt's
// action line read no entries on RELEASED: the line and the total said 0 while the budget counted
// the metered items. Now the line's amount is their known sum, as the customer reported it. The
// PENDING half needs a contract change (the total is the sum of the known lines) and is not here.
// Two orgs.
import { type Db, proposeGenericAction, settleUnknown, startCall, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
// The registry as the API builds it; relative, like the db fixtures (no new package dependency).
import { createRegistry, httpRequestAdapter } from "../../actions-core/src/index.js";
import { type DelegatedTenant, delegatedTenant } from "../../db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "../../db/test/pg.js";
import { buildReceipt } from "../src/index.js";

type K = "A" | "B";
const HOUR = 3_600_000;

describePg("R6-M1: metered entries on a RELEASED action line (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, DelegatedTenant>;
  const registry = createRegistry([httpRequestAdapter]);
  let n = 0;

  /** A delegated http.request of tenant k with a hold of 100000, its operation started. */
  const act = async (k: K) => {
    const now = new Date();
    const p = await withOrg(app, ten[k].org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: ten[k].org, agentId: ten[k].agent },
        {
          idempotencyKey: `r6m1-${String(++n)}`,
          type: "http.request",
          payload: {
            method: "POST",
            url: `https://api.example.com/v1/runs/${String(n)}`,
            summary: "Run a model",
          },
          estimate: { amount_micros: "100000", currency: "USD" },
          expiresAt: new Date(Math.floor(now.getTime() / 1000) * 1000 + HOUR),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: ten[k].keys[0],
        },
        now,
      ),
    );
    const [op] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select id from model_operations where action_id = ${p.actionId}::uuid and kind = 'action'`,
    );
    const operation = op?.id ?? "";
    await withOrg(app, ten[k].org, (tx) => startCall(tx, operation));
    return { action: p.actionId, operation };
  };
  const item = (id: string, amount: string) => ({
    provider: "acme-llm",
    provider_request_id: id,
    amount_micros: amount,
  });
  const report = (k: K, op: string, items: unknown[]) =>
    withOrg(pgx.admin, ten[k].org, (tx) =>
      queryRows(
        tx,
        sql`select * from record_reported_usage(${op}::uuid, ${JSON.stringify(items)}::jsonb)`,
      ),
    );
  const receipt = (k: K, id: string) =>
    withOrg(app, ten[k].org, (tx) => buildReceipt(tx, ten[k].org, id, "USD"));
  const actionLine = (r: Awaited<ReturnType<typeof receipt>>) =>
    r.cost.lines.find((l) => l.kind === "action");

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const)
      ten[k] = await delegatedTenant(pgx, `R6M1${k}`, 1_000_000_000n, { personOwner: true });
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("RELEASED by an operator's not_charged after a metered item: the line and the total say 49999, not 0", async () => {
    const sibling = await act("A");
    await report("A", sibling.operation, [item("req-held-2", "0")]);
    const victim = await act("A");
    await report("A", victim.operation, [item("req-held-2", "900000"), item("req-own-2", "49999")]);
    await withOrg(app, ten.A.org, (tx) =>
      settleUnknown(tx, {
        operationId: victim.operation,
        userId: ten.A.user,
        decision: "not_charged",
        note: "R6-M1 test",
      }),
    );
    const [s] = await queryRows<{ s: string }>(
      pgx.admin,
      sql`select cost_status as s from model_operations where id = ${victim.operation}::uuid`,
    );
    expect(s?.s).toBe("RELEASED");

    const r = await receipt("A", victim.action);
    expect(r.cost.total).toEqual({ state: "known", amount_micros: "49999" });
    expect(actionLine(r)).toMatchObject({
      cost_status: "RELEASED",
      amount: { state: "known", amount_micros: "49999", basis: "customer_reported" },
      metered: { state: "not_applicable" },
    });

    // A released hold with nothing metered still spent nothing (org B).
    const b = await act("B");
    await withOrg(app, ten.B.org, (tx) =>
      settleUnknown(tx, {
        operationId: b.operation,
        userId: ten.B.user,
        decision: "not_charged",
        note: "R6-M1 test",
      }),
    );
    const rb = await receipt("B", b.action);
    expect(actionLine(rb)?.amount.state).toBe("not_applicable");
    expect(rb.cost.total).toEqual({ state: "known", amount_micros: "0" });
  });
});
