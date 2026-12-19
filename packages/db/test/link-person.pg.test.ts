// The operator step that gives a person who never signed in a user of an existing org
// (src/ops/link-person.ts). Two orgs (rules 2 and 16); the sign-in is the real one.
import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, createMagicLink, signInWithMagicLink } from "../src/index.js";
import { normalizeEmail } from "../../../apps/api/src/auth/identity.js";
import {
  LinkUsageError,
  NOT_LINKED,
  linkPerson,
  normalizeAddress,
  runLinkCli,
} from "../src/ops/link-person.js";
import * as schema from "../src/schema.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));

describePg("link-person: a new user of an org for a person who never signed in", () => {
  let pgx: FreshPostgres;
  let auth: Db;
  let authPool: pg.Pool;
  const org = { A: "", B: "" };

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 5 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
    org.A = await createOrg(pgx.admin, "Demo client A");
    org.B = await createOrg(pgx.admin, "Client B");
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  const signIn = async (email: string) => {
    const tokenHash = fresh();
    await createMagicLink(auth, { email, tokenHash, ipHmac: hash("ip"), ttlSeconds: 900, maxLive: 3 }); // prettier-ignore
    const got = await signInWithMagicLink(auth, {
      tokenHash,
      sessionSecretHash: fresh(),
      ipHmac: hash("ip"),
      sessionTtlSeconds: 3600,
      signupsPerIpDay: 1000,
      budgetLimitMicros: 5_000_000n,
      budgetCurrency: "USD",
    });
    if (got === null) throw new Error("no sign-in");
    return got;
  };
  const count = async (q: ReturnType<typeof sql>) =>
    (await queryRows<{ n: string }>(pgx.admin, q))[0]?.n;
  /** Every `user_linked` account event (rule 3), as (org, user) pairs. */
  const linkedEvents = () =>
    queryRows<{ org_id: string; user_id: string }>(
      pgx.admin,
      sql`select org_id, user_id from auth_events where kind = 'user_linked' order by occurred_at, id`,
    );

  it("the first sign-in of the linked address opens that org, as its new user, with role approver by default", async () => {
    const linked = await linkPerson(pgx.admin, org.A, "  Approver@Example.TEST\n");
    expect(linked.orgId).toBe(org.A);
    const s = await signIn("approver@example.test");
    expect(s).toMatchObject({ orgId: org.A, userId: linked.userId });
    const [u] = await queryRows<{ role: string; org_id: string }>(
      pgx.admin,
      sql`select role, org_id from users where id = ${linked.userId}::uuid`,
    );
    expect(u).toEqual({ role: "approver", org_id: org.A });
    // Rule 3: exactly one account event, in the same transaction, naming the new user.
    expect((await linkedEvents()).filter((e) => e.user_id === linked.userId)).toEqual([
      { org_id: org.A, user_id: linked.userId },
    ]);
    // No signup happened: org B and every other org are untouched; no sample workspace.
    expect(await count(sql`select count(*)::text as n from organizations`)).toBe("2");
    expect(await count(sql`select count(*)::text as n from users where org_id = ${org.B}::uuid`)).toBe("0"); // prettier-ignore
  });

  it("an address that already belongs to a person is refused, and nothing is written", async () => {
    const before = await signIn("used@example.test"); // signup: a sample workspace
    const events = (await linkedEvents()).length;
    await expect(linkPerson(pgx.admin, org.B, "used@example.test")).rejects.toBeInstanceOf(
      LinkUsageError,
    );
    expect(await count(sql`select count(*)::text as n from users where org_id = ${org.B}::uuid`)).toBe("0"); // prettier-ignore
    expect((await signIn("used@example.test")).orgId).toBe(before.orgId);
    expect(await linkedEvents()).toHaveLength(events);
  });

  it("an admin or owner is named for its role, with its own one event", async () => {
    const C = await createOrg(pgx.admin, "C");
    const linked = await linkPerson(pgx.admin, C, "owner-link@example.test", "owner");
    const [u] = await queryRows<{ display_name: string; role: string }>(
      pgx.admin,
      sql`select display_name, role from users where id = ${linked.userId}::uuid`,
    );
    expect(u).toEqual({ display_name: "Demo owner", role: "owner" });
    expect((await linkedEvents()).filter((e) => e.user_id === linked.userId)).toEqual([
      { org_id: C, user_id: linked.userId },
    ]);
  });

  it("refuses an unknown, a locked or an erased org, a bad id and a bad address, writing nothing", async () => {
    const people = () => count(sql`select count(*)::text as n from people`);
    const n = await people();
    const events = (await linkedEvents()).length;
    const refused = (o: string, a = "x1@example.test") =>
      expect(linkPerson(pgx.admin, o, a)).rejects.toBeInstanceOf(LinkUsageError);
    await refused("00000000-0000-4000-8000-000000000000");
    await refused(org.B.toUpperCase());
    await refused(org.B, "not an address");
    await refused(org.B, "a@b.example\nc@d.example");
    // An account (platform) org: its person would see every client of the account.
    const account = await createOrg(pgx.admin, "Account", "platform");
    await refused(account);
    await expect(
      linkPerson(pgx.admin, org.B, "x2@example.test", "viewer" as "approver"),
    ).rejects.toBeInstanceOf(LinkUsageError);
    const locked = await createOrg(pgx.admin, "Locked");
    await pgx.adminPool.query("select lock_account($1::uuid, 'operator', 'test')", [locked]);
    await refused(locked);
    const erased = await createOrg(pgx.admin, "Erased");
    await pgx.admin.execute(
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), 'gone-link@example.test') returning id),
               r as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                     select gen_random_uuid(), p.id, array[${erased}::uuid], repeat('a', 64), 'test', 'test', '{}'::jsonb from p returning id)
          insert into org_content_erasures (org_id, erased_at, erasure_request_id) select ${erased}::uuid, now(), r.id from r`,
    );
    const m = await people();
    await refused(erased);
    expect(await people()).toBe(m);
    expect(Number(m) - Number(n)).toBe(1); // only the erasure fixture's own person
    expect(await linkedEvents()).toHaveLength(events);
  });

  it("stores only what the API's normalizeEmail would present at sign-in, and refuses the rest", () => {
    const inputs = [
      "  Mixed@Example.TEST\n",
      "a@b",
      "ab",
      "soft\u00adhyphen@example.test",
      "iso\u2066late@example.test",
      "fn\u2061@example.test",
      "zero\u200bwidth@example.test",
      "nul\u0000@example.test",
      "two@@example.test",
      "@example.test",
      "x@",
      "tab\t@example.test",
      "J\u030c@example.test",
      `${"a".repeat(250)}@b.c`,
    ];
    for (const raw of inputs) {
      let ours: string | null;
      try {
        ours = normalizeAddress(raw);
      } catch (e) {
        expect(e).toBeInstanceOf(LinkUsageError);
        ours = null;
      }
      expect([raw, ours]).toEqual([raw, normalizeEmail(raw)]);
    }
  });

  it("a concurrent first sign-in of the same address wins, and the script refuses with nothing written", async () => {
    const events = (await linkedEvents()).length;
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query(
        "insert into people (id, email) values (gen_random_uuid(), 'race@example.test')",
      );
      // The outcome is caught at once: the script may reject as soon as the commit below releases
      // the row, before this test reaches its assertion, and an unobserved rejection fails the run.
      const run = linkPerson(pgx.admin, org.B, "race@example.test").then(
        () => undefined,
        (e: unknown) => e,
      );
      let waited = false;
      for (let i = 0; i < 200 && !waited; i++) {
        const w = await pgx.adminPool.query(
          "select count(*)::int as n from pg_locks where locktype = 'transactionid' and not granted",
        );
        waited = (w.rows[0] as { n: number }).n > 0;
        if (!waited) await new Promise((res) => setTimeout(res, 25));
      }
      // The script was blocked on the open insert: a race, not a sequential duplicate.
      expect(waited).toBe(true);
      await c.query("commit");
      expect(await run).toBeInstanceOf(LinkUsageError);
    } finally {
      c.release();
    }
    expect(await count(sql`select count(*)::text as n from users where org_id = ${org.B}::uuid`)).toBe("0"); // prettier-ignore
    expect(await linkedEvents()).toHaveLength(events);
  });

  it("the runtime roles cannot do it: a user with a person is the owner's to write", async () => {
    const appUrl = pgx.app;
    await expectDbError(linkPerson(appUrl, org.B, "app-try@example.test"), /permission denied/);
  });

  it("the CLI prints the ids and never the address; usage, refusal and database errors are fixed text", async () => {
    const lines: string[] = [];
    const io = (argv: string[], stdin: string, owner: Db | null = pgx.admin) => ({
      argv,
      env: {},
      stdin: () => Promise.resolve(stdin),
      out: (l: string) => lines.push(`out ${l}`),
      err: (l: string) => lines.push(`err ${l}`),
      ...(owner === null ? {} : { owner }),
    });
    expect(await runLinkCli(io([org.B, "owner"], "Cli-Person@example.test\n"))).toBe(0);
    expect(lines.at(-1)).toMatch(
      new RegExp(`^out linked user=[0-9a-f-]{36} org=${org.B} role=owner$`),
    );
    expect(await runLinkCli(io([org.B], "cli-person@example.test"))).toBe(2);
    expect(await runLinkCli(io([org.B, "x@example.test"], ""))).toBe(2);
    expect(await runLinkCli(io([org.B, "approver", "x"], ""))).toBe(2);
    expect(await runLinkCli(io([], "x@example.test"))).toBe(2);
    expect(await runLinkCli(io([org.B], ""))).toBe(2);
    expect(await runLinkCli(io([org.B], "y@example.test", null))).toBe(2);
    expect(await runLinkCli(io([org.B], "z@example.test", pgx.app))).toBe(1);
    expect(lines.at(-1)).toBe(`err ${NOT_LINKED}`);
    expect(lines.join("\n")).not.toMatch(/example\.test/i);
  });
});
