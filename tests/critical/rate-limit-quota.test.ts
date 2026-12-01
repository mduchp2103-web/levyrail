// C4 adversarial cases for migration 0029 (PR #250): rate-limit buckets and the daily action
// quota. Real PostgreSQL 17, two tenants (plus an agency parent and its child).
import { createOrg } from "../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../packages/db/test/pg.js";
import { afterAll, beforeAll, expect, it } from "vitest";

type Q = (s: string, p?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

describePg("0029 rate limits and quota — C4 adversarial cases", () => {
  let pg: FreshPostgres;
  let A = "";
  let B = "";
  let parent = "";
  let child = "";

  /** Runs f in one transaction as `role`, with app.org_id = org; returns "ok" or the SQLSTATE. */
  async function as(
    role: string,
    org: string | null,
    f: (q: Q) => Promise<unknown>,
    isolation = "read committed",
  ): Promise<string> {
    const c = await pg.adminPool.connect();
    try {
      await c.query(`begin isolation level ${isolation}`);
      await c.query(`set local role ${role}`);
      if (org !== null) await c.query("select set_config('app.org_id', $1, true)", [org]);
      await f((s, p) => c.query(s, p));
      await c.query("commit");
      return "ok";
    } catch (e) {
      await c.query("rollback").catch(() => undefined);
      return (e as { code?: string }).code ?? "error";
    } finally {
      c.release();
    }
  }
  const used = async (org: string) =>
    (
      await pg.adminPool.query<{ n: number }>(
        "select coalesce(sum(actions), 0)::int n from public.org_daily_usage where org_id = $1",
        [org],
      )
    ).rows[0]?.n;
  const take = (org: string, max: number) =>
    as("levyrail_app", org, async (q) => {
      const r = await q("select take_action_quota($1) t", [max]);
      if (r.rows[0]?.t !== true) throw Object.assign(new Error("full"), { code: "FULL" });
    });

  beforeAll(async () => {
    pg = await freshPostgres();
    A = await createOrg(pg.admin, "A");
    B = await createOrg(pg.admin, "B");
    parent = await createOrg(pg.admin, "Agency", "platform");
    child = await createOrg(pg.admin, "Client", "seller", parent);
  });
  afterAll(async () => {
    await pg.close();
  });

  it("1. temp tables named like the two tables do not fool the functions (escape #208)", async () => {
    const r = await as("levyrail_app", A, async (q) => {
      await q(
        "create temp table org_daily_usage (org_id uuid, day date, actions int) on commit drop",
      );
      await q(
        "create temp table rate_limit_buckets (bucket text, window_seconds int, window_start timestamptz, count int) on commit drop",
      );
      await q("insert into org_daily_usage values ($1, current_date, -1000)", [A]);
      const t = await q("select take_action_quota(1) t");
      const h = await q("select allowed from rate_limit_hit($1, 60, 1)", [`ip:${"c".repeat(64)}`]);
      const temp = await q("select count(*)::int n from pg_temp.rate_limit_buckets");
      if (t.rows[0]?.t !== true || h.rows[0]?.allowed !== true || temp.rows[0]?.n !== 0)
        throw Object.assign(new Error("shadowed"), { code: "SHADOWED" });
    });
    expect(r).toBe("ok");
    expect(await used(A)).toBe(1);
    expect(await take(A, 1)).toBe("FULL");
  });

  it("2. a tenant sees only its own usage; an agency parent's unit is its own, not its child's", async () => {
    expect(await take(B, 5)).toBe("ok");
    expect(await take(child, 5)).toBe("ok");
    expect(await take(parent, 5)).toBe("ok");
    expect([await used(A), await used(B), await used(child), await used(parent)]).toEqual([
      1, 1, 1, 1,
    ]);
    const seen: Record<string, number> = {};
    for (const [name, org] of [
      ["A", A],
      ["B", B],
      ["child", child],
    ] as const) {
      await as("levyrail_app", org, async (q) => {
        seen[name] = Number((await q("select count(*) n from org_daily_usage")).rows[0]?.n);
      });
    }
    expect(seen).toEqual({ A: 1, B: 1, child: 1 });
  });

  it("3. a malformed or empty app.org_id fails closed and takes nothing", async () => {
    const before = (
      await pg.adminPool.query<{ n: number }>(
        "select coalesce(sum(actions),0)::int n from public.org_daily_usage",
      )
    ).rows[0]?.n;
    expect(await take("not-a-uuid", 5)).toBe("22P02");
    expect(await as("levyrail_app", "", (q) => q("select take_action_quota(5)"))).toBe("42501");
    expect(await as("levyrail_app", null, (q) => q("select take_action_quota(5)"))).toBe("42501");
    const after = (
      await pg.adminPool.query<{ n: number }>(
        "select coalesce(sum(actions),0)::int n from public.org_daily_usage",
      )
    ).rows[0]?.n;
    expect(after).toBe(before);
  });

  it("4. under REPEATABLE READ two takers at the last unit never both succeed", async () => {
    const org = await createOrg(pg.admin, "RR");
    const c1 = await pg.adminPool.connect();
    const c2 = await pg.adminPool.connect();
    try {
      for (const c of [c1, c2]) {
        await c.query("begin isolation level repeatable read");
        await c.query("set local role levyrail_app");
        await c.query("select set_config('app.org_id', $1, true)", [org]);
        await c.query("select 1");
      }
      const first = (await c1.query<{ t: boolean }>("select take_action_quota(1) t")).rows[0]?.t;
      const second = c2.query<{ t: boolean }>("select take_action_quota(1) t").then(
        (r) => String(r.rows[0]?.t),
        (e: unknown) => (e as { code?: string }).code ?? "error",
      );
      await c1.query("commit");
      const outcome = await second;
      await c2.query("rollback");
      expect([first, ["false", "40001"].includes(outcome)]).toEqual([true, true]);
      expect(await used(org)).toBe(1);
    } finally {
      c1.release();
      c2.release();
    }
  });

  it("5. the auth role reaches neither table nor function; the app role cannot write usage", async () => {
    const out: Record<string, string> = {};
    out.authHit = await as("levyrail_auth", null, (q) =>
      q("select * from rate_limit_hit($1, 60, 1)", [`ip:${"d".repeat(64)}`]),
    );
    out.authQuota = await as("levyrail_auth", A, (q) => q("select take_action_quota(1)"));
    out.authRead = await as("levyrail_auth", A, (q) => q("select * from org_daily_usage"));
    out.appReset = await as("levyrail_app", A, (q) => q("update org_daily_usage set actions = 0"));
    out.appDelete = await as("levyrail_app", A, (q) => q("delete from org_daily_usage"));
    out.appBuckets = await as("levyrail_app", null, (q) => q("delete from rate_limit_buckets"));
    expect(out).toEqual({
      authHit: "42501",
      authQuota: "42501",
      authRead: "42501",
      appReset: "42501",
      appDelete: "42501",
      appBuckets: "42501",
    });
    expect(await used(A)).toBe(1);
  });

  it("6. an address in clear or an upper-case hash is refused as a bucket name", async () => {
    for (const b of [
      "ip:203.0.113.7",
      `ip:${"A".repeat(64)}`,
      `ip:${"a".repeat(63)}`,
      `IP:${"a".repeat(64)}`,
      `ip:${"a".repeat(64)}\n`,
    ]) {
      expect(
        await as("levyrail_app", null, (q) => q("select * from rate_limit_hit($1, 60, 1)", [b])),
      ).toBe("23514");
    }
  });
});
