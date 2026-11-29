// C4 adversarial cases for migration 0026 (issue #208, PR #214): a SECURITY DEFINER function must
// never read an object the caller created in its own session. Before 0026, pg_temp was searched
// first for relations, so a temporary table named like a real one replaced it inside functions
// that run as the owner. These cases aim at the four failures: a fake budget (budget exceeded),
// a fake draft pool (another tenant's draft), a fake key row (authentication). Real PostgreSQL 17,
// two tenants, two sites.
import { budgets, cmsDrafts, costReservations, modelOperations, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Tenant, tenant, workflow } from "../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../packages/db/test/pg.js";

const HOLD = 510_000n;
const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";

describePg("SECURITY DEFINER functions ignore the caller's temporary objects (0026)", () => {
  let pg: FreshPostgres;
  const ten = {} as Record<"A" | "B", Tenant & { budget: string; wf: string[] }>;

  beforeAll(async () => {
    pg = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pg.admin, k);
      const t = await withOrg(pg.app, org, (tx) => tenant(tx, k, 6, org));
      const wf: string[] = [];
      for (let i = 0; i < 4; i++)
        wf.push((await withOrg(pg.app, org, (tx) => workflow(tx, t, `w${String(i)}`))).id);
      const [b] = await pg.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: 1_000_000n })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "", wf };
    }
  });
  afterAll(async () => {
    await pg.close();
  });

  it("a temporary budgets table with a huge limit does not let a tenant hold more than its real budget", async () => {
    const A = ten.A;
    const tryHold = (i: number) =>
      withOrg(pg.app, A.org, async (tx) => {
        await tx.execute(sql`create temp table if not exists budgets (like public.budgets)`);
        await tx.execute(sql`delete from budgets`);
        await tx.execute(
          sql`insert into budgets select * from public.budgets where id = ${A.budget}`,
        );
        await tx.execute(sql`update budgets set limit_micros = 1000000000000`);
        const [op] = await tx
          .insert(modelOperations)
          .values({
            orgId: A.org,
            workflowId: A.wf[i] ?? "",
            provider: "anthropic",
            model: "claude-haiku-5-5",
            priceVersionId: PRICE,
            maxInputTokens: 1_000_000,
            maxOutputTokens: 4_000,
            costCapMicros: HOLD,
          })
          .returning();
        await tx.insert(costReservations).values({
          orgId: A.org,
          budgetId: A.budget,
          operationId: op?.id ?? "",
          amountMicros: HOLD,
          expiresAt: new Date(Date.now() + 3_600_000),
        });
      }).then(
        () => "held",
        (e: unknown) => {
          let t = "";
          for (let x: unknown = e; x instanceof Error; x = x.cause) t += x.message;
          return /budget_exceeded/.test(t) ? "budget_exceeded" : `error: ${t.slice(0, 120)}`;
        },
      );
    // 1 000 000 fits one hold of 510 000, not two.
    expect([await tryHold(0), await tryHold(1), await tryHold(2)]).toEqual([
      "held",
      "budget_exceeded",
      "budget_exceeded",
    ]);
    const held = await pg.adminPool.query<{ s: string }>(
      "select coalesce(sum(amount_micros), 0)::text s from cost_reservations where budget_id = $1",
      [A.budget],
    );
    expect(BigInt(held.rows[0]?.s ?? "-1")).toBe(HOLD);
  });

  it("a temporary cms_drafts table cannot hand tenant A a draft of tenant B's site", async () => {
    const [bDraft] = await pg.admin.select().from(cmsDrafts);
    const foreign = (await pg.admin.select().from(cmsDrafts)).find(
      (d) => d.orgId === ten.B.org && d.assignedWorkflowId === null,
    );
    expect(bDraft).toBeDefined();
    if (foreign === undefined) throw new Error("tenant B has no free draft");
    const got = await withOrg(pg.app, ten.A.org, async (tx) => {
      await tx.execute(sql`create temp table if not exists cms_drafts (like public.cms_drafts)`);
      await tx.execute(sql`delete from cms_drafts`);
      await tx.execute(
        sql`insert into cms_drafts (id, org_id, site_id, post_id, created_at)
            values (${foreign.id}, ${ten.A.org}, ${ten.A.site}, ${foreign.postId}, now() - interval '1 year')`,
      );
      return workflow(tx, ten.A, "temp-pool").then(
        (w) => w.draft,
        () => "refused",
      );
    });
    expect(got).not.toBe(foreign.id);
    const after = (await pg.admin.select().from(cmsDrafts)).find((d) => d.id === foreign.id);
    expect(after?.assignedWorkflowId ?? null).toBeNull();
  });

  it("every SECURITY DEFINER function of schema public lists pg_temp last in its search_path", async () => {
    const r = await pg.adminPool.query<{ fn: string; path: string | null }>(
      `select p.oid::regprocedure::text fn,
              (select substring(c from '^search_path=(.*)$') from unnest(p.proconfig) c
                where c like 'search_path=%') path
         from pg_proc p
        where p.pronamespace = 'public'::regnamespace and p.prosecdef`,
    );
    const bad = r.rows.filter((x) => !/(^|,\s*)pg_temp$/.test(x.path ?? ""));
    expect(bad).toEqual([]);
    expect(r.rows.length).toBeGreaterThan(10);
  });
});
