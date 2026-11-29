// FAILURE 3: a budget exceeded. Real Postgres under role levyrail_app, two tenants, each with its
// own site, workflows and budget.
import { budgets, costReservations, modelOperations, withOrg } from "@levyrail/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Tenant, tenant, workflow } from "../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../packages/db/test/pg.js";

const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";
const HOLD = 510_000n; // ADR-004a §6
const LIMIT = 2_000_000n; // three holds fit (1 530 000), a fourth would not (2 040 000)
const RACERS = 12;

describePg("budget — concurrent reservations at the limit", () => {
  let pg: FreshPostgres;
  const ten = {} as Record<"A" | "B", Tenant & { budget: string; wf: string[] }>;

  beforeAll(async () => {
    pg = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pg.admin, k);
      const t = await withOrg(pg.app, org, (tx) => tenant(tx, k, RACERS, org));
      const wf: string[] = [];
      for (let i = 0; i < RACERS; i++)
        wf.push((await withOrg(pg.app, org, (tx) => workflow(tx, t, `w${String(i)}`))).id);
      const [b] = await pg.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: LIMIT })
        .returning();
      if (!b) throw new Error("budget missing");
      ten[k] = { ...t, budget: b.id, wf };
    }
  });
  afterAll(async () => {
    await pg.close();
  });

  const reserve = (k: "A" | "B", i: number) =>
    withOrg(pg.app, ten[k].org, async (tx) => {
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: ten[k].org,
          workflowId: ten[k].wf[i] ?? "",
          provider: "anthropic",
          model: "claude-haiku-5-5",
          priceVersionId: PRICE,
          maxInputTokens: 1_000_000,
          maxOutputTokens: 4_000,
          costCapMicros: HOLD,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: ten[k].org,
        budgetId: ten[k].budget,
        operationId: op?.id ?? "",
        amountMicros: HOLD,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
    });

  it("twelve racers per tenant: holds never exceed the limit, and one tenant never uses the other's budget", async () => {
    const results = await Promise.allSettled(
      (["A", "B"] as const).flatMap((k) =>
        Array.from({ length: RACERS }, (_, i) => reserve(k, i).then(() => k)),
      ),
    );
    for (const k of ["A", "B"] as const) {
      const {
        rows: [row],
      } = await pg.adminPool.query<{ held: string; n: string }>(
        `select coalesce(sum(amount_micros), 0)::text as held, count(*)::text as n
           from cost_reservations where budget_id = $1`,
        [ten[k].budget],
      );
      expect(BigInt(row?.held ?? "-1")).toBe(3n * HOLD);
      expect(BigInt(row?.held ?? "-1") <= LIMIT).toBe(true);
      expect(row?.n).toBe("3");
      const granted = results.filter((r) => r.status === "fulfilled" && r.value === k);
      expect(granted).toHaveLength(3);
    }
    const refused = results.filter((r) => r.status === "rejected");
    expect(refused).toHaveLength(2 * (RACERS - 3));
    for (const r of refused) {
      let text = "";
      for (let e: unknown = r.reason; e instanceof Error; e = e.cause) text += e.message;
      expect(text).toMatch(/budget_exceeded/);
    }
    // No operation exists without its hold: a refused racer left nothing behind.
    const {
      rows: [orphans],
    } = await pg.adminPool.query<{ n: string }>(
      `select count(*)::text as n from model_operations o
        where not exists (select 1 from cost_reservations r where r.operation_id = o.id)`,
    );
    expect(orphans?.n).toBe("0");
  });

  it("a tenant cannot reserve against the other tenant's budget", async () => {
    await expect(
      withOrg(pg.app, ten.A.org, (tx) =>
        tx.insert(costReservations).values({
          orgId: ten.A.org,
          budgetId: ten.B.budget,
          operationId: crypto.randomUUID(),
          amountMicros: HOLD,
          expiresAt: new Date(Date.now() + 3_600_000),
        }),
      ),
    ).rejects.toThrow();
  });
});

describe("budget — delegated mode and the remaining LEV-004 write paths", () => {
  it.todo(
    "LEV-012 (ADR-007 §5.11): two concurrent proposals whose estimates fit only once → one hold",
  );
  it.todo("LEV-012 (ADR-007 §5.11): hold expired or budget blocked → no token");
  it.todo(
    "LEV-012 (ADR-007 §5.9): reported cost above the reservation → full metered entry, exact overage, budget blocked; next propose and token refused",
  );
  it.todo(
    "LEV-012 (ADR-007 §5.10): one provider_request_id reported for two actions of one org is counted once",
  );
  it.todo(
    "LEV-012 (ADR-007 §5.12): deny, reject, cancel and expiry before a token release the hold exactly once",
  );
  it.todo(
    "LEV-012 (ADR-007 §5.8): report with cost unknown → hold stays PENDING, receipt cost pending, never 0",
  );
  it.todo(
    "LEV-004 (ADR-004b §2): usage with one provider request id is charged once; a differing duplicate changes nothing",
  );
  it.todo("LEV-004 (ADR-004b §3): two concurrent releases produce one event and one released_at");
  it.todo(
    "LEV-016 (ADR-007 §2.7): check_budget never shows another tenant's budget and holds nothing",
  );
});
