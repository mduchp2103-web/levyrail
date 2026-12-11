// C4 adversarial cases for migration 0027 (PR #226, magic links). Real PostgreSQL 17, two orgs.
// The API role cannot touch people or links; the auth role only through the two functions; a
// token is consumed once; a shadow temp table is ignored; the per-email lock never waits.
import { createHash } from "node:crypto";
import { users } from "@levyrail/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOrg } from "../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../packages/db/test/pg.js";

const h = (s: string) => createHash("sha256").update(s).digest("hex");
// 0105 (#385): a token is spent by the sign-in step only; consume_magic_link is the owner's.
const SIGN_IN =
  "select person_id from sign_in_with_magic_link($1, $2, $3, interval '1 hour', 1000, 1000000, 'USD', null)";
async function as(
  pg: FreshPostgres,
  role: string,
  f: (q: (s: string, p?: unknown[]) => Promise<{ rows: unknown[] }>) => Promise<unknown>,
): Promise<string> {
  const c = await pg.adminPool.connect();
  try {
    await c.query("begin");
    await c.query(`set local role ${role}`);
    await f((s, p) => c.query(s, p) as never);
    await c.query("commit");
    return "ok";
  } catch (e) {
    await c.query("rollback").catch(() => undefined);
    return (e as { code?: string }).code ?? String(e);
  } finally {
    c.release();
  }
}

describePg("0027 magic links — C4 adversarial cases", () => {
  let pg: FreshPostgres;
  let orgA = "",
    userA = "",
    personB = "";
  beforeAll(async () => {
    pg = await freshPostgres();
    orgA = await createOrg(pg.admin, "A");
    await createOrg(pg.admin, "B");
    const [u] = await pg.admin
      .insert(users)
      .values({ orgId: orgA, displayName: "A user" })
      .returning();
    userA = u?.id ?? "";
    personB =
      (
        await pg.adminPool.query<{ id: string }>(
          "insert into people (id, email) values (gen_random_uuid(), 'b@example.com') returning id",
        )
      ).rows[0]?.id ?? "";
  });
  afterAll(async () => {
    await pg.close();
  });

  it("each role is refused outside its functions; a token is consumed exactly once", async () => {
    const out: Record<string, string> = {};
    out.appUpdatePerson = await as(pg, "levyrail_app", async (q) => {
      await q("select set_config('app.org_id', $1, true)", [orgA]);
      const r = await q("update users set person_id = $1 where id = $2 returning id", [
        personB,
        userA,
      ]);
      if (r.rows.length === 0) throw Object.assign(new Error("0 rows"), { code: "0rows" });
    });
    out.appCreate = await as(pg, "levyrail_app", (q) =>
      q("select create_magic_link('a@example.com', $1, $2, interval '15 minutes', 3)", [
        h("t1"),
        h("ip"),
      ]),
    );
    out.appReadPeople = await as(pg, "levyrail_app", (q) => q("select * from people"));
    out.authReadTokens = await as(pg, "levyrail_auth", (q) => q("select * from magic_link_tokens"));
    out.authCreate = await as(pg, "levyrail_auth", (q) =>
      q("select create_magic_link('a@example.com', $1, $2, interval '15 minutes', 3)", [
        h("t1"),
        h("ip"),
      ]),
    );
    out.authCreateUpper = await as(pg, "levyrail_auth", (q) =>
      q("select create_magic_link('A@Example.com', $1, $2, interval '15 minutes', 3)", [
        h("t2"),
        h("ip"),
      ]),
    );
    out.authTempShadow = await as(pg, "levyrail_auth", async (q) => {
      await q(
        "create temp table magic_link_tokens (id uuid, email text, token_hash text, ip_hmac text, created_at timestamptz, expires_at timestamptz, consumed_at timestamptz)",
      );
      await q(
        "insert into magic_link_tokens values (gen_random_uuid(), 'x@example.com', $1, $2, now(), now() + interval '1 hour', null)",
        [h("fake"), h("ip")],
      );
      const r = await q(SIGN_IN, [h("fake"), h("s-fake"), h("ip")]);
      if (r.rows.length > 0)
        throw Object.assign(new Error("fake consumed"), { code: "FAKE_TOKEN_ACCEPTED" });
    });
    const twice = await Promise.all(
      [1, 2].map(() =>
        pg.adminPool.connect().then(async (c) => {
          try {
            await c.query("set role levyrail_auth");
            return (await c.query(SIGN_IN, [h("t1"), h(`s${Math.random()}`), h("ip")])).rows.length;
          } finally {
            await c.query("reset role");
            c.release();
          }
        }),
      ),
    );
    out.consumeTwiceConcurrently = twice.sort().join(",");
    out.authOldConsume = await as(pg, "levyrail_auth", (q) =>
      q("select email from consume_magic_link($1)", [h("t1")]),
    );
    const holder = await pg.adminPool.connect();
    await holder.query("begin");
    await holder.query("set local role levyrail_app");
    await holder.query(
      "select pg_advisory_xact_lock(hashtextextended('magic_link:' || 'c@example.com', 0))",
    );
    const t0 = Date.now();
    out.lockedByAppRole = await as(pg, "levyrail_auth", (q) =>
      q("select create_magic_link('c@example.com', $1, $2, interval '15 minutes', 3)", [
        h("t3"),
        h("ip"),
      ]),
    );
    out.lockedWaitMs = Date.now() - t0 < 4000 ? "<4s" : ">=4s";
    await holder.query("rollback");
    holder.release();
    out.ttlTwoHours = await as(pg, "levyrail_auth", (q) =>
      q("select create_magic_link('d@example.com', $1, $2, interval '2 hours', 3)", [
        h("t4"),
        h("ip"),
      ]),
    );
    expect(out).toEqual({
      appUpdatePerson: "42501", // the API role cannot relink a user to another person
      appCreate: "42501", // nor create a link
      appReadPeople: "42501", // nor read people
      authReadTokens: "42501", // the auth role cannot read token rows directly
      authCreate: "ok",
      authCreateUpper: "23514", // e-mail must be normalised by the caller
      authTempShadow: "ok", // a temp table named magic_link_tokens is not used by the function
      consumeTwiceConcurrently: "0,1", // two concurrent consumes: exactly one wins
      authOldConsume: "42501", // 0105 (#385): the auth role can no longer spend a token without signing in
      lockedByAppRole: "55P03", // a held per-email lock fails fast instead of waiting
      lockedWaitMs: "<4s",
      ttlTwoHours: "22023", // lifetime above the allowed maximum is refused
    });
  }, 60_000);
});
