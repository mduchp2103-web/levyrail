// REAL POSTGRES: migration 0049 (ADR-005 §2.8, issue #191 item 12,
// docs/lev-006/spec-auth-housekeeping.md). auth_housekeeping() is the only delete path on
// magic_link_tokens, rate_limit_buckets, sessions and auth_events. Tenants A and B carry rows of
// the same ages; rows are written by the owner with chosen times (the write paths stamp the
// database clock, and nothing here waits 90 days).
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type Db, authHousekeeping } from "../src/index.js";
import { createOrg, seedOrgGraph } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const TABLES = ["magic_link_tokens", "rate_limit_buckets", "sessions", "auth_events"] as const;
type Table = (typeof TABLES)[number];
const LIMIT: Record<Table, string> = {
  magic_link_tokens: "24 hours",
  rate_limit_buckets: "1 day",
  sessions: "90 days",
  auth_events: "90 days",
};
const hex64 = () => randomUUID().replace(/-/g, "").repeat(2);

describePg("auth_housekeeping() (0049, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let admin: Db;
  const org = {} as Record<"A" | "B", string>;
  const user = {} as Record<"A" | "B", { user: string; person: string }>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ({ app, admin } = pgx);
    for (const k of ["A", "B"] as const) {
      org[k] = await createOrg(admin, `hk-${k}`);
      await seedOrgGraph(admin, org[k], `hk${k}`);
      const [u, p] = [randomUUID(), randomUUID()];
      await admin.execute(
        sql`insert into people (id, email) values (${p}::uuid, ${`hk-${k.toLowerCase()}@example.com`})`,
      );
      await admin.execute(
        sql`insert into users (id, org_id, display_name, person_id) values (${u}::uuid, ${org[k]}::uuid, ${k}, ${p}::uuid)`,
      );
      user[k] = { user: u, person: p };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });
  // Every case starts from four empty tables: old rows go by the function itself, the rest by
  // the owner with the triggers off (the only way to remove a young auth event).
  beforeEach(async () => {
    await pgx.adminPool.query(`
      begin; set local session_replication_role = replica;
      delete from magic_link_tokens; delete from rate_limit_buckets;
      delete from sessions; delete from auth_events; delete from oauth_flows; delete from chat_link_codes;
      delete from email_checks; commit;`);
  });

  /** One row of `table` for tenant k whose retention clock started `ago` before now. */
  const row = async (table: Table, k: "A" | "B", ago: string): Promise<string> => {
    const id = randomUUID();
    const end = sql`(clock_timestamp() - ${ago}::interval)`;
    if (table === "magic_link_tokens")
      await admin.execute(sql`
        insert into magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at)
        select ${id}::uuid, ${`hk-${k.toLowerCase()}@example.com`}, ${hex64()}, ${hex64()},
               x.e - interval '10 minutes', x.e from (select ${end} as e) x`);
    else if (table === "rate_limit_buckets")
      await admin.execute(sql`
        insert into rate_limit_buckets (bucket, window_seconds, window_start, count)
        select ${`key:${id}`}, 60, x.e - interval '60 seconds', 3 from (select ${end} as e) x`);
    else if (table === "sessions")
      await admin.execute(sql`
        insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
        select ${id}::uuid, ${org[k]}::uuid, ${user[k].user}::uuid, ${user[k].person}::uuid,
               ${hex64()}, ${hex64()}, x.e - interval '8 hours', x.e from (select ${end} as e) x`);
    else
      await admin.execute(sql`
        insert into auth_events (id, org_id, kind, occurred_at)
        select ${id}::uuid, ${org[k]}::uuid, 'account_created', ${end}`);
    return id;
  };
  const present = async (table: Table, id: string): Promise<boolean> => {
    const where =
      table === "rate_limit_buckets" ? sql`bucket = ${`key:${id}`}` : sql`id = ${id}::uuid`;
    const rows = await queryRows(admin, sql`select 1 from ${sql.identifier(table)} where ${where}`);
    return rows.length === 1;
  };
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

  it("deletes only rows past the retention, in both tenants, and returns what it deleted", async () => {
    const past = {} as Record<Table, string[]>;
    const inside = {} as Record<Table, string[]>;
    for (const t of TABLES) {
      past[t] = [];
      inside[t] = [];
      for (const k of ["A", "B"] as const) {
        past[t].push(await row(t, k, `${LIMIT[t]} 1 second`));
        inside[t].push(await row(t, k, `${LIMIT[t]} -1 minute`));
      }
    }
    expect(await authHousekeeping(app)).toEqual({
      magicLinkTokens: 2,
      rateLimitBuckets: 2,
      sessions: 2,
      authEvents: 2,
      oauthFlows: 0,
      chatLinkCodes: 0,
      emailChecks: 0,
    });
    for (const t of TABLES) {
      for (const id of past[t]) expect([t, await present(t, id)]).toEqual([t, false]);
      for (const id of inside[t]) expect([t, await present(t, id)]).toEqual([t, true]);
    }
    // A second call finds nothing.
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

  it("a session's 90 days start at its revocation, or at its expiry if that came first", async () => {
    // Expires in 90 days minus 4 hours ago (not yet past), revoked 5 hours earlier: past.
    const revokedEarly = await row("sessions", "A", "90 days -4 hours");
    await admin.execute(
      sql`update sessions set revoked_at = expires_at - interval '5 hours' where id = ${revokedEarly}::uuid`,
    );
    // Expired past the limit, revoked yesterday: the expiry counts.
    const revokedLate = await row("sessions", "B", "90 days 1 minute");
    await admin.execute(
      sql`update sessions set revoked_at = clock_timestamp() - interval '1 day' where id = ${revokedLate}::uuid`,
    );
    // Same expiry as the first, never revoked: stays. Revoked inside the limit: stays.
    const live = await row("sessions", "B", "90 days -4 hours");
    const revokedInside = await row("sessions", "A", "90 days -4 hours");
    await admin.execute(
      sql`update sessions set revoked_at = expires_at - interval '3 hours' where id = ${revokedInside}::uuid`,
    );
    expect((await authHousekeeping(app)).sessions).toBe(2);
    expect(await present("sessions", revokedEarly)).toBe(false);
    expect(await present("sessions", revokedLate)).toBe(false);
    expect(await present("sessions", live)).toBe(true);
    expect(await present("sessions", revokedInside)).toBe(true);
  });

  it("only the runtime role runs it, and no role deletes from the four tables directly", async () => {
    const old = {} as Record<Table, string>;
    for (const t of TABLES) old[t] = await row(t, "A", `${LIMIT[t]} 30 minutes`);
    for (const role of ["levyrail_auth", "levyrail_ops"])
      expect([
        role,
        await sqlstate(as(role, (tx) => tx.execute(sql`select * from auth_housekeeping()`))),
      ]).toEqual([role, "42501"]);
    for (const role of ["levyrail_app", "levyrail_auth", "levyrail_ops"])
      for (const t of TABLES)
        expect([
          role,
          t,
          await sqlstate(as(role, (tx) => tx.execute(sql`delete from ${sql.identifier(t)}`))),
        ]).toEqual([role, t, "42501"]);
    for (const t of TABLES) expect([t, await present(t, old[t])]).toEqual([t, true]);
    // The trigger function is nobody's to call.
    expect(
      await sqlstate(as("levyrail_app", (tx) => tx.execute(sql`select auth_events_guard()`))),
    ).toBe("42501");
  });

  it("auth_events stays append-only for the owner: no update, no truncate, no delete of a young event", async () => {
    const young = await row("auth_events", "A", "89 days 23 hours");
    const old = await row("auth_events", "B", "90 days 1 minute");
    for (const id of [young, old])
      expect(
        await sqlstate(
          admin.execute(sql`update auth_events set kind = 'account_locked' where id = ${id}::uuid`),
        ),
      ).toBe("42501");
    expect(await sqlstate(admin.execute(sql`truncate auth_events`))).toBe("42501");
    const refused = admin.execute(sql`delete from auth_events where id = ${young}::uuid`);
    await expect(refused).rejects.toThrow();
    expect(
      await sqlstate(admin.execute(sql`delete from auth_events where id = ${young}::uuid`)),
    ).toBe("42501");
    expect(await present("auth_events", young)).toBe(true);
    expect(await present("auth_events", old)).toBe(true);
  });

  it("the caller's time zone does not move a limit: a day is 24 hours, 90 days are 2160 hours", async () => {
    // Interval days are calendar days of the session's zone; this zone's rules put a 26-hour
    // jump inside the last 90 days. Neither the function nor the trigger may follow it.
    const ZONE = "AAA+12BBB-14,M11.1.0,M3.1.0";
    const young = {} as Record<Table, string>;
    const hours = {
      magic_link_tokens: 23,
      rate_limit_buckets: 23,
      sessions: 2158,
      auth_events: 2158,
    };
    for (const t of TABLES)
      young[t] = await row(t, t === "sessions" ? "A" : "B", `${String(hours[t])} hours`);
    const counts = await as("levyrail_app", async (tx) => {
      await tx.execute(sql.raw(`set local timezone = '${ZONE}'`));
      return queryRows<Record<Table, string>>(tx, sql`select * from auth_housekeeping()`);
    });
    expect(counts.map((c) => TABLES.map((t) => Number(c[t])))).toEqual([[0, 0, 0, 0]]);
    for (const t of TABLES) expect([t, await present(t, young[t])]).toEqual([t, true]);
    // The owner's own DELETE of the young event, in that zone: still refused.
    expect(
      await sqlstate(
        admin.transaction(async (tx) => {
          await tx.execute(sql.raw(`set local timezone = '${ZONE}'`));
          await tx.execute(sql`delete from auth_events where id = ${young.auth_events}::uuid`);
        }),
      ),
    ).toBe("42501");
    expect(await present("auth_events", young.auth_events)).toBe(true);
  });

  it("a call never waits for a row another transaction holds: it skips it", async () => {
    const held = await row("magic_link_tokens", "A", "3 days");
    const free = await row("magic_link_tokens", "B", "3 days");
    const holder = await pgx.adminPool.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from magic_link_tokens where id = $1 for update", [held]);
      const counts = await as("levyrail_app", async (tx) => {
        await tx.execute(sql`set local lock_timeout = '500ms'`);
        return queryRows<Record<Table, string>>(tx, sql`select * from auth_housekeeping()`);
      });
      expect(Number(counts[0]?.magic_link_tokens)).toBe(1);
      expect(await present("magic_link_tokens", free)).toBe(false);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    expect(await present("magic_link_tokens", held)).toBe(true);
    expect((await authHousekeeping(app)).magicLinkTokens).toBe(1);
  });

  it("one call takes at most 10 000 rows of a table, oldest first; the next call takes the rest", async () => {
    await admin.execute(sql`
      insert into rate_limit_buckets (bucket, window_seconds, window_start, count)
      select 'ip:' || lpad(to_hex(g), 64, '0'), 60,
             date_trunc('minute', clock_timestamp()) - interval '3 days' - g * interval '1 minute', 1
      from generate_series(1, 10001) g`);
    const newest = `ip:${(1).toString(16).padStart(64, "0")}`;
    expect((await authHousekeeping(app)).rateLimitBuckets).toBe(10_000);
    const left = await queryRows<{ bucket: string }>(
      admin,
      sql`select bucket from rate_limit_buckets`,
    );
    expect(left.map((r) => r.bucket)).toEqual([newest]);
    expect((await authHousekeeping(app)).rateLimitBuckets).toBe(1);
  });

  it("concurrent calls delete every old row exactly once", async () => {
    await admin.execute(sql`
      insert into magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at)
      select gen_random_uuid(), 'hk-a@example.com', encode(sha256(g::text::bytea), 'hex'),
             encode(sha256('ip'::bytea), 'hex'),
             clock_timestamp() - interval '3 days', clock_timestamp() - interval '3 days' + interval '10 minutes'
      from generate_series(1, 3000) g`);
    const counts = await Promise.all([1, 2, 3, 4].map(() => authHousekeeping(app)));
    // A call skips rows another call holds, so each may see fewer; together and with one more
    // pass they take all 3000, none twice.
    const rest = await authHousekeeping(app);
    expect(counts.reduce((s, c) => s + c.magicLinkTokens, 0) + rest.magicLinkTokens).toBe(3000);
    expect(await queryRows(admin, sql`select 1 from magic_link_tokens`)).toHaveLength(0);
  });

  it("leaves what sign-in and the limits read, and every other table, as they were", async () => {
    // Ten tokens of one address in the last 24 hours (what create_magic_link counts), a live
    // session, and the current rate-limit window with its count.
    await admin.execute(sql`
      insert into magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at)
      select gen_random_uuid(), 'hk-b@example.com', encode(sha256(('k' || g)::bytea), 'hex'),
             encode(sha256('ip'::bytea), 'hex'),
             clock_timestamp() - g * interval '2 hours' - interval '1 hour',
             clock_timestamp() - g * interval '2 hours' - interval '50 minutes'
      from generate_series(1, 10) g`);
    const live = await row("sessions", "A", "-1 hour");
    const current = await row("rate_limit_buckets", "A", "-30 seconds");
    for (const t of TABLES) await row(t, "B", `${LIMIT[t]} 30 minutes`);
    const others = ["organizations", "users", "people", "api_keys", "kill_switches", "agents"];
    const census = async () =>
      Promise.all(
        others.map(async (t) => {
          const r = await queryRows<{ n: string }>(
            admin,
            sql`select count(*) as n from ${sql.identifier(t)}`,
          );
          return [t, Number(r[0]?.n)];
        }),
      );
    const before = await census();
    expect(await authHousekeeping(app)).toEqual({
      magicLinkTokens: 1,
      rateLimitBuckets: 1,
      sessions: 1,
      authEvents: 1,
      oauthFlows: 0,
      chatLinkCodes: 0,
      emailChecks: 0,
    });
    const counted = await queryRows(
      admin,
      sql`select 1 from magic_link_tokens where email = 'hk-b@example.com' and created_at > clock_timestamp() - interval '24 hours'`,
    );
    expect(counted).toHaveLength(10);
    expect(await present("sessions", live)).toBe(true);
    const bucket = await queryRows<{ count: number }>(
      admin,
      sql`select count from rate_limit_buckets where bucket = ${`key:${current}`}`,
    );
    expect(bucket).toEqual([{ count: 3 }]);
    expect(await census()).toEqual(before);
    expect(before.find(([t]) => t === "users")?.[1]).toBeGreaterThanOrEqual(2);
  });
});
