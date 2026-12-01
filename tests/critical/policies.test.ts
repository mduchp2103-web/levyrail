// C4 adversarial cases for 0031 (PR #284): policy versions. Real PostgreSQL 17, two tenants.
import { createHash } from "node:crypto";
import pg_ from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOrg } from "../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../packages/db/test/pg.js";

const h = (s: string) => createHash("sha256").update(s).digest("hex");

describePg("0031 — C4 adversarial cases", () => {
  let pg: FreshPostgres;
  const org: Record<string, string> = {};
  const user: Record<string, string> = {};
  beforeAll(async () => {
    pg = await freshPostgres();
    for (const k of ["A", "B"]) {
      org[k] = await createOrg(pg.admin, k);
      const u = await pg.adminPool.query<{ id: string }>(
        "insert into users (id, org_id, display_name) values (gen_random_uuid(), $1, $2) returning id",
        [org[k], k],
      );
      user[k] = u.rows[0]?.id ?? "";
    }
  });
  afterAll(async () => {
    await pg.close();
  });
  async function as(
    o: string,
    f: (
      q: (s: string, p?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>,
    ) => Promise<unknown>,
    fresh = false,
  ) {
    // fresh: a new connection, so no plan cached by an earlier call can hide a temp table.
    const c = fresh
      ? new pg_.Client({ connectionString: pg.adminPool.options.connectionString })
      : await pg.adminPool.connect();
    if (fresh) await c.connect();
    try {
      await c.query("begin");
      await c.query("set local role levyrail_app");
      await c.query("select set_config('app.org_id', $1, true)", [o]);
      const r = await f((s, p) => c.query(s, p));
      await c.query("commit");
      return r;
    } catch (e) {
      await c.query("rollback").catch(() => undefined);
      return (e as { code?: string }).code ?? "error";
    } finally {
      if (fresh) await c.end();
      else (c as pg_.PoolClient).release();
    }
  }
  const publish = (
    k: string,
    q: (s: string, p?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>,
  ) =>
    q(
      `insert into policies (id, org_id, document, document_hash, created_by_user_id)
       values (gen_random_uuid(), $1, '{"schema":"levyrail.policy.v1","default":"REQUIRE_APPROVAL","rules":[]}', $2, $3) returning version`,
      [org[k], h(`d${String(Math.random())}`), user[k]],
    );

  it("a temp policy_heads of the caller changes nothing: versions come from public.policy_heads", async () => {
    const v1 = await as(org.A ?? "", async (q) => (await publish("A", q)).rows[0]?.version);
    const v2 = await as(
      org.A ?? "",
      async (q) => {
        await q(
          "create temp table policy_heads (org_id uuid primary key, version int) on commit drop",
        );
        await q("insert into pg_temp.policy_heads values ($1, 998)", [org.A]);
        return (await publish("A", q)).rows[0]?.version;
      },
      true,
    );
    const head = await pg.adminPool.query<{ version: number }>(
      "select version from public.policy_heads where org_id = $1",
      [org.A],
    );
    expect([v1, v2, head.rows[0]?.version]).toEqual([1, 2, 2]);
  });

  it("the app role cannot write policy_heads, nor update or delete a policy; B's head is untouched", async () => {
    const out = {
      heads: await as(org.A ?? "", (q) => q("update policy_heads set version = 1")),
      insertHead: await as(org.A ?? "", (q) =>
        q("insert into policy_heads values ($1, 50)", [org.B]),
      ),
      update: await as(org.A ?? "", (q) => q("update policies set document = '{}'::jsonb")),
      del: await as(org.A ?? "", (q) => q("delete from policies")),
      forB: await as(org.A ?? "", (q) => publish("B", q)),
    };
    expect(out).toEqual({
      heads: "42501",
      insertHead: "42501",
      update: "42501",
      del: "42501",
      forB: "42501",
    });
    const b = await pg.adminPool.query("select 1 from public.policy_heads where org_id = $1", [
      org.B,
    ]);
    expect(b.rowCount).toBe(0);
  });
});
