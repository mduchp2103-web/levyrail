// REAL POSTGRES: migration 0098 (ADR-011 §2.1 with ADR-005 §2.8): auth_housekeeping() also
// deletes oauth_flows 24 hours after their expiry. Tenants A and B carry flows of the same ages,
// next to sign-in flows that have no tenant; rows are written by the owner with chosen times
// (the write paths stamp the database clock, and nothing here waits a day).
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type Db, authHousekeeping } from "../src/index.js";
import { createOrg, seedOrgGraph } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
type Kind = "login" | "connect" | "slack_install";
const hex64 = () => randomUUID().replace(/-/g, "").repeat(2);

describePg("auth_housekeeping() and oauth_flows (0098, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let admin: Db;
  const org = {} as Record<K, string>;
  const user = {} as Record<K, string>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ({ app, admin } = pgx);
    for (const k of ["A", "B"] as const) {
      org[k] = await createOrg(admin, `of-${k}`);
      await seedOrgGraph(admin, org[k], `of${k}`);
      const [u, p] = [randomUUID(), randomUUID()];
      await admin.execute(
        sql`insert into people (id, email) values (${p}::uuid, ${`of-${k.toLowerCase()}@example.com`})`,
      );
      await admin.execute(
        sql`insert into users (id, org_id, display_name, person_id) values (${u}::uuid, ${org[k]}::uuid, ${k}, ${p}::uuid)`,
      );
      user[k] = u;
    }
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    await admin.execute(sql`delete from oauth_flows`);
  });

  /** One flow whose expiry was `ago` before now; a connect or Slack flow is tenant k's. */
  const flow = async (kind: Kind, k: K, ago: string, consumed = false): Promise<string> => {
    const id = randomUUID();
    const tenant = kind !== "login";
    await admin.execute(sql`
      insert into oauth_flows (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at,
                               consumed_at, org_id, user_id, session_id, host)
      select ${id}::uuid, ${kind},
             ${kind === "login" ? "github" : kind === "connect" ? "shopify" : "slack"},
             ${hex64()}, ${hex64()}, x.e - interval '10 minutes', x.e,
             case when ${consumed} then x.e - interval '9 minutes' end,
             ${tenant ? org[k] : null}::uuid, ${tenant ? user[k] : null}::uuid,
             ${tenant ? randomUUID() : null}::uuid,
             ${kind === "connect" ? `of-${k.toLowerCase()}.myshopify.com` : null}
        from (select clock_timestamp() - ${ago}::interval as e) x`);
    return id;
  };
  const left = async () =>
    (await queryRows<{ id: string }>(admin, sql`select id from oauth_flows`)).map((r) => r.id);
  const as = <T>(role: string, fn: (tx: Db) => Promise<T>): Promise<T> =>
    admin.transaction(async (tx) => {
      await tx.execute(sql.raw(`set local role ${role}`));
      return fn(tx);
    });
  const sqlstate = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (err) {
      for (let e: unknown = err; e instanceof Error; e = e.cause) {
        const code = (e as { code?: unknown }).code;
        if (typeof code === "string") return code;
      }
      return "no sqlstate";
    }
    return "succeeded";
  };

  it("deletes a flow 24 hours after its expiry and not before: every purpose, consumed or not, both tenants", async () => {
    const past: string[] = [];
    const inside: string[] = [];
    for (const k of ["A", "B"] as const)
      for (const kind of ["login", "connect", "slack_install"] as const)
        for (const consumed of [false, true]) {
          past.push(await flow(kind, k, "24 hours 1 second", consumed));
          inside.push(await flow(kind, k, "24 hours -1 minute", consumed));
        }
    // A flow that is still live, and one that expired a minute ago.
    inside.push(await flow("login", "A", "-5 minutes"), await flow("connect", "B", "1 minute"));
    const first = await authHousekeeping(app);
    expect(first.oauthFlows).toBe(12);
    expect((await left()).sort()).toEqual([...inside].sort());
    for (const id of past) expect(await left()).not.toContain(id);
    // A second call finds nothing; the other four counts are numbers as before.
    expect(await authHousekeeping(app)).toEqual({
      magicLinkTokens: 0,
      rateLimitBuckets: 0,
      sessions: 0,
      authEvents: 0,
      oauthFlows: 0,
      chatLinkCodes: 0,
      emailChecks: 0,
    });
  });

  it("returns five counts under their names, the new one last", async () => {
    await flow("login", "A", "30 hours");
    await flow("connect", "B", "30 hours");
    const res = await pgx.adminPool.query("select * from auth_housekeeping()");
    expect(res.fields.map((f) => f.name)).toEqual([
      "magic_link_tokens",
      "rate_limit_buckets",
      "sessions",
      "auth_events",
      "oauth_flows",
      "chat_link_codes",
      "email_checks",
    ]);
    expect(Number((res.rows[0] as { oauth_flows: string }).oauth_flows)).toBe(2);
  });

  it("one call deletes at most 10 000 flows, oldest first; the next call takes the rest", async () => {
    await admin.execute(sql`
      insert into oauth_flows (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at)
      select gen_random_uuid(), 'login', 'google', encode(sha256(('s' || g)::bytea), 'hex'),
             encode(sha256(('i' || g)::bytea), 'hex'),
             x.e - g * interval '1 second' - interval '10 minutes', x.e - g * interval '1 second'
        from generate_series(1, 10001) g, (select clock_timestamp() - interval '25 hours' as e) x`);
    expect((await authHousekeeping(app)).oauthFlows).toBe(10_000);
    // The one that is left is the youngest (g = 1).
    const [rest] = await queryRows<{ n: number; youngest: boolean }>(
      admin,
      sql`select count(*)::int as n,
                 bool_and(state_hash = encode(sha256('s1'::bytea), 'hex')) as youngest from oauth_flows`,
    );
    expect(rest).toEqual({ n: 1, youngest: true });
    expect((await authHousekeeping(app)).oauthFlows).toBe(1);
  });

  it("only the runtime role runs it, and no role deletes from oauth_flows directly", async () => {
    await flow("login", "A", "30 hours");
    for (const role of ["levyrail_auth", "levyrail_ops"])
      expect([
        role,
        await sqlstate(as(role, (tx) => tx.execute(sql`select * from auth_housekeeping()`))),
      ]).toEqual([role, "42501"]);
    for (const role of ["levyrail_app", "levyrail_auth", "levyrail_ops"])
      expect([
        role,
        await sqlstate(as(role, (tx) => tx.execute(sql`delete from oauth_flows`))),
      ]).toEqual([role, "42501"]);
    expect(await left()).toHaveLength(1);
    expect(
      await sqlstate(
        as("levyrail_app", (tx) => tx.execute(sql`select * from auth_housekeeping()`)),
      ),
    ).toBe("succeeded");
    expect(await left()).toHaveLength(0);
  });
});
