// C4 adversarial cases for 0033 (PR #344). Real PostgreSQL 17, two tenants.
import { createApiKey } from "@levyrail/db";
import pg_ from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOrg } from "../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../packages/db/test/pg.js";

type Q = (s: string, p?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
describePg("0033 API key actors — C4 adversarial cases", () => {
  let pg: FreshPostgres;
  const org: Record<string, string> = {};
  const user: Record<string, string> = {};
  let keyA = "";
  beforeAll(async () => {
    pg = await freshPostgres();
    org.parent = await createOrg(pg.admin, "Agency", "platform");
    org.child = await createOrg(pg.admin, "Client", "seller", org.parent);
    for (const k of ["A", "B", "parent", "child"]) {
      org[k] ??= await createOrg(pg.admin, k);
      user[k] =
        (
          await pg.adminPool.query<{ id: string }>(
            "insert into users (id, org_id, display_name) values (gen_random_uuid(), $1, $2) returning id",
            [org[k], k],
          )
        ).rows[0]?.id ?? "";
    }
    keyA = (await createApiKey(pg.admin, org.A ?? "", ["actions:read"], { pepper: "p".repeat(40) }))
      .id;
  });
  afterAll(async () => {
    await pg.close();
  });
  async function as(
    role: string,
    o: string | null,
    f: (q: Q) => Promise<unknown>,
    iso = "read committed",
    fresh = false,
  ) {
    // fresh: a new connection, so no plan cached by an earlier call can hide a temp table.
    const c = fresh
      ? new pg_.Client({ connectionString: pg.adminPool.options.connectionString })
      : await pg.adminPool.connect();
    if (fresh) await c.connect();
    try {
      await c.query(`begin isolation level ${iso}`);
      await c.query(`set local role ${role}`);
      if (o !== null) await c.query("select set_config('app.org_id', $1, true)", [o]);
      await f((s, p) => c.query(s, p));
      await c.query("commit");
      return "ok";
    } catch (e) {
      await c.query("rollback").catch(() => undefined);
      return (e as { code?: string }).code ?? "error";
    } finally {
      if (fresh) await c.end();
      else (c as pg_.PoolClient).release();
    }
  }
  const insertKey = (q: Q, o: string, by: string | null, max: string | null) =>
    (max === null
      ? Promise.resolve()
      : q("select set_config('levyrail.max_live_keys', $1, true)", [max])
    ).then(() =>
      q(
        `insert into public.api_keys (id, org_id, prefix, secret_hash, scopes, created_by_user_id, created_at)
         values (gen_random_uuid(), $1, 'lr_test_' || substr(md5(random()::text), 1, 8), md5(random()::text) || md5(random()::text), '{actions:read}', $2, now())`,
        [o, by],
      ),
    );

  it("forged revocation flag, cross-org creator or revoker, missing limit, temp shadow, auth role, limit under concurrency", async () => {
    const out: Record<string, unknown> = {};
    out.flagForgery = await as("levyrail_app", org.A ?? "", async (q) => {
      await q("select set_config('levyrail.api_key_revoke', 'on', true)");
      await q("update api_keys set revoked_at = now(), revoked_by_user_id = $1 where id = $2", [
        user.A,
        keyA,
      ]);
    });
    out.revokerOtherOrg = await as("levyrail_app", org.A ?? "", (q) =>
      q("select revoke_api_key($1, now(), $2)", [keyA, user.B]),
    );
    out.createOtherOrg = await as("levyrail_app", org.A ?? "", (q) =>
      insertKey(q, org.B ?? "", user.B ?? "", "10"),
    );
    out.creatorOtherOrg = await as("levyrail_app", org.A ?? "", (q) =>
      insertKey(q, org.A ?? "", user.B ?? "", "10"),
    );
    out.noLimit = await as("levyrail_app", org.A ?? "", (q) =>
      insertKey(q, org.A ?? "", user.A ?? "", null),
    );
    out.repeatable = await as(
      "levyrail_app",
      org.A ?? "",
      (q) => insertKey(q, org.A ?? "", user.A ?? "", "10"),
      "repeatable read",
    );
    // A has exactly 1 live key and the limit is 1: counting an empty temp api_keys would let it in.
    out.shadow = await as(
      "levyrail_app",
      org.A ?? "",
      async (q) => {
        await q("create temp table api_keys (org_id uuid, revoked_at timestamptz) on commit drop");
        await insertKey(q, org.A ?? "", user.A ?? "", "1");
      },
      "read committed",
      true,
    );
    out.authRevoke = await as("levyrail_auth", org.A ?? "", (q) =>
      q("select revoke_api_key($1, now(), null)", [keyA]),
    );
    // concurrency at the limit: A has 1 live (keyA) + maybe shadow-created; limit = live+3
    const live = Number(
      (
        await pg.adminPool.query<{ n: string }>(
          "select count(*) n from api_keys where org_id = $1 and revoked_at is null",
          [org.A],
        )
      ).rows[0]?.n,
    );
    const res = await Promise.all(
      Array.from({ length: 10 }, () =>
        as("levyrail_app", org.A ?? "", (q) =>
          insertKey(q, org.A ?? "", user.A ?? "", String(live + 3)),
        ),
      ),
    );
    out.concurrentOk = res.filter((r) => r === "ok").length;
    out.concurrentRefused = res.filter((r) => r === "LRK01").length;
    const ev = await pg.adminPool.query<{ n: string }>(
      "select count(*) n from auth_events where org_id = $1 and kind = 'api_key_created'",
      [org.A],
    );
    const keys = await pg.adminPool.query<{ n: string }>(
      "select count(*) n from api_keys where org_id = $1",
      [org.A],
    );
    expect(Number(ev.rows[0]?.n)).toBe(Number(keys.rows[0]?.n));
    expect({ ...out, liveBefore: live }).toEqual({
      flagForgery: "42501",
      revokerOtherOrg: "42501",
      createOtherOrg: "42501",
      creatorOtherOrg: "42501",
      noLimit: "22023",
      repeatable: "22023",
      shadow: "LRK01",
      authRevoke: "42501",
      concurrentOk: 3,
      concurrentRefused: 7,
      liveBefore: 1,
    });
  });

  it("the agency parent sees its client's keys but creates none there, whoever is named creator", async () => {
    const out: Record<string, unknown> = {};
    out.seesChild = await as("levyrail_app", org.parent ?? "", async (q) => {
      await createApiKey(pg.admin, org.child ?? "", ["actions:read"], { pepper: "p".repeat(40) });
      const n = Number(
        (await q("select count(*) n from api_keys where org_id = $1", [org.child])).rows[0]?.n,
      );
      if (n !== 1)
        throw Object.assign(new Error("parent does not see the child's key"), { code: "VIS" });
    });
    out.parentCreator = await as("levyrail_app", org.parent ?? "", (q) =>
      insertKey(q, org.child ?? "", user.parent ?? "", "10"),
    );
    out.childCreator = await as("levyrail_app", org.parent ?? "", (q) =>
      insertKey(q, org.child ?? "", user.child ?? "", "10"),
    );
    out.childItself = await as("levyrail_app", org.child ?? "", (q) =>
      insertKey(q, org.child ?? "", user.child ?? "", "10"),
    );
    expect(out).toEqual({
      seesChild: "ok",
      parentCreator: "42501",
      childCreator: "42501",
      childItself: "ok",
    });
  });
});
