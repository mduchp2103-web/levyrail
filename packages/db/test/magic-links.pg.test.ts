// REAL POSTGRES: migration 0027 (issue #191 slice A1a; ADR-005 §2.1, §2.2, §2.8).
// people and magic_link_tokens have no org_id (an e-mail address is global), so "two tenants"
// here means: two client orgs' sessions get the same answers and reach neither table, and one
// address' limits never depend on another address or on who asks.
import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, consumeMagicLink, createMagicLink, users, withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hex = (s: string) => createHash("sha256").update(s).digest("hex");
const token = () => hex(randomBytes(32).toString("hex"));
const IP = hex("ip");

describePg("people and magic links (0027, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let A: string;
  let B: string;
  const link = (email: string, over: Partial<Parameters<typeof createMagicLink>[1]> = {}) => ({
    email,
    tokenHash: token(),
    ipHmac: IP,
    ttlSeconds: 900,
    maxLive: 3,
    ...over,
  });

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    A = await createOrg(pgx.admin, "A");
    B = await createOrg(pgx.admin, "B");
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("the runtime role reaches neither table, with or without a tenant", async () => {
    const attempts = [
      sql`select * from people`,
      sql`insert into people (id, email) values (gen_random_uuid(), 'x@example.com')`,
      sql`update people set deleted_at = now()`,
      sql`delete from people`,
      sql`select * from magic_link_tokens`,
      sql`insert into magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at)
          values (gen_random_uuid(), 'x@example.com', ${token()}, ${IP}, now(), now() + interval '1 minute')`,
      sql`update magic_link_tokens set consumed_at = null`,
      sql`delete from magic_link_tokens`,
    ];
    for (const q of attempts) {
      await expectDbError(app.execute(q), /permission denied/);
      for (const org of [A, B])
        await expectDbError(
          withOrg(app, org, (tx) => tx.execute(q)),
          /permission denied/,
        );
    }
  });

  it("a token works once: the address comes back, then never again", async () => {
    const l = link("once@example.com");
    expect(await createMagicLink(app, l)).toBe(true);
    expect(await consumeMagicLink(app, l.tokenHash)).toBe("once@example.com");
    expect(await consumeMagicLink(app, l.tokenHash)).toBeNull();
    // Unknown and malformed hashes give the same answer as a used one.
    expect(await consumeMagicLink(app, token())).toBeNull();
    expect(await consumeMagicLink(app, "not-a-hash")).toBeNull();
    expect(await consumeMagicLink(app, "")).toBeNull();
  });

  it("twenty concurrent verifies of one token: exactly one gets the address", async () => {
    const l = link("race@example.com");
    await createMagicLink(app, l);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => consumeMagicLink(app, l.tokenHash)),
    );
    expect(results.filter((r) => r === "race@example.com")).toHaveLength(1);
    expect(results.filter((r) => r === null)).toHaveLength(19);
  });

  it("an expired token is refused; the database clock decides, not the caller", async () => {
    const l = link("expired@example.com");
    await createMagicLink(app, l);
    await pgx.admin.execute(
      sql`update magic_link_tokens set created_at = created_at - interval '20 minutes',
            expires_at = expires_at - interval '20 minutes' where token_hash = ${l.tokenHash}`,
    );
    expect(await consumeMagicLink(app, l.tokenHash)).toBeNull();
    const [row] = await queryRows<{ consumed_at: string | null }>(
      pgx.admin,
      sql`select consumed_at from magic_link_tokens where token_hash = ${l.tokenHash}`,
    );
    expect(row?.consumed_at).toBeNull();
  });

  it("at most max_live live tokens per address; a consumed one frees a place", async () => {
    const email = "live@example.com";
    const first = link(email, { maxLive: 2 });
    expect(await createMagicLink(app, first)).toBe(true);
    expect(await createMagicLink(app, link(email, { maxLive: 2 }))).toBe(true);
    expect(await createMagicLink(app, link(email, { maxLive: 2 }))).toBe(false);
    // Another address is not affected.
    expect(await createMagicLink(app, link("other@example.com", { maxLive: 2 }))).toBe(true);
    await consumeMagicLink(app, first.tokenHash);
    expect(await createMagicLink(app, link(email, { maxLive: 2 }))).toBe(true);
  });

  it("three per hour and ten per day per address, however many are still live", async () => {
    const email = "hour@example.com";
    for (let i = 0; i < 3; i++)
      expect(await createMagicLink(app, link(email, { maxLive: 99 }))).toBe(true);
    expect(await createMagicLink(app, link(email, { maxLive: 99 }))).toBe(false);
    // Two hours later the hour limit is free again; seven more reach ten for the day.
    const age = (interval: string) =>
      pgx.admin.execute(
        sql`update magic_link_tokens set created_at = created_at - ${interval}::interval,
              expires_at = expires_at - ${interval}::interval where email = ${email}`,
      );
    for (let round = 0; round < 3; round++) {
      await age("2 hours");
      const want = round < 2 ? [true, true, true] : [true, false, false];
      for (const w of want)
        expect(await createMagicLink(app, link(email, { maxLive: 99 }))).toBe(w);
    }
    const [n] = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from magic_link_tokens where email = ${email}`,
    );
    expect(n?.n).toBe("10");
    await age("25 hours");
    expect(await createMagicLink(app, link(email, { maxLive: 99 }))).toBe(true);
  });

  it("twelve concurrent requests for one address: exactly three tokens", async () => {
    const email = "burst@example.com";
    const results = await Promise.all(
      Array.from({ length: 12 }, () => createMagicLink(app, link(email, { maxLive: 99 }))),
    );
    expect(results.filter(Boolean)).toHaveLength(3);
    const [n] = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from magic_link_tokens where email = ${email}`,
    );
    expect(n?.n).toBe("3");
  });

  it("the answer does not depend on whether the address has an account, nor on the tenant asking", async () => {
    await pgx.admin.execute(
      sql`insert into people (id, email) values (gen_random_uuid(), 'known@example.com')`,
    );
    const known = await withOrg(app, A, (tx) => createMagicLink(tx, link("known@example.com")));
    const unknown = await withOrg(app, B, (tx) => createMagicLink(tx, link("unknown@example.com")));
    expect([known, unknown]).toEqual([true, true]);
  });

  it("only a normalised address, a SHA-256 token hash and a bounded lifetime are accepted", async () => {
    for (const email of [
      "Upper@example.com",
      " space@example.com",
      "two@@example.com",
      "a@b@c.example",
      "no-at.example.com",
      "sp ace@example.com",
      "tab\t@example.com",
      "@example.com",
      "x@",
      `${"a".repeat(250)}@example.com`,
    ])
      await expectDbError(createMagicLink(app, link(email)), /email_format/);
    await expectDbError(
      createMagicLink(app, link("a@example.com", { tokenHash: "abc" })),
      /token_hash/,
    );
    await expectDbError(
      createMagicLink(app, link("a@example.com", { ipHmac: "1.2.3.4" })),
      /ip_hmac/,
    );
    for (const over of [{ ttlSeconds: 0 }, { ttlSeconds: 3601 }, { maxLive: 0 }])
      await expectDbError(createMagicLink(app, link("a@example.com", over)), /invalid argument/);
    // The same token hash cannot be stored twice, for any address.
    const l = link("dup@example.com");
    await createMagicLink(app, l);
    await expectDbError(
      createMagicLink(app, link("dup2@example.com", { tokenHash: l.tokenHash })),
      /token_hash_unique/,
    );
  });

  it("a tenant cannot attach a person to a user: only the owner's provisioning may", async () => {
    const [p] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into people (id, email) values (gen_random_uuid(), 'victim@example.com') returning id`,
    );
    const person = p?.id ?? "";
    for (const org of [A, B])
      await expectDbError(
        withOrg(app, org, (tx) =>
          tx.insert(users).values({ orgId: org, displayName: "me", personId: person }),
        ),
        /person_id is set only by account provisioning/,
      );
    // Without a person the existing insert works as before.
    await withOrg(app, A, (tx) => tx.insert(users).values({ orgId: A, displayName: "approver" }));
    // The owner may attach, once per org.
    await pgx.admin.insert(users).values({ orgId: A, displayName: "p", personId: person });
    await expectDbError(
      pgx.admin.insert(users).values({ orgId: A, displayName: "p2", personId: person }),
      /users_person_id_org_id_key/,
    );
    await pgx.admin.insert(users).values({ orgId: B, displayName: "p", personId: person });
  });

  it("the two functions are executable by levyrail_app only", async () => {
    const fns = await queryRows<{ name: string; grantees: string[] }>(
      pgx.admin,
      sql`select p.proname as name,
                 array(select coalesce(r.rolname, 'PUBLIC') from aclexplode(p.proacl) a
                       left join pg_roles r on r.oid = a.grantee
                       where a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner order by 1)::text[] as grantees
          from pg_proc p where p.proname in ('create_magic_link', 'consume_magic_link') order by 1`,
    );
    expect(fns).toEqual([
      { name: "consume_magic_link", grantees: ["levyrail_app"] },
      { name: "create_magic_link", grantees: ["levyrail_app"] },
    ]);
  });
});
