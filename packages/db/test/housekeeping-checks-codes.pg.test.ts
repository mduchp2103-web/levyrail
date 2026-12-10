// REAL POSTGRES: migration 0099 (ADR-005 §2.8 as amended in #1189): auth_housekeeping() also
// deletes chat link codes 24 hours after their expiry, and e-mail checks that were never used
// 24 hours after theirs. A used e-mail check is the proof of a confirmed address and stays.
// Tenants A and B carry rows of the same ages; rows are written by the owner with chosen times
// (the write paths stamp the database clock, and nothing here waits a day).
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type Db,
  authHousekeeping,
  confirmEmailCheck,
  startEmailCheck,
  withOrg,
  writeNotificationSettings,
} from "../src/index.js";
import { type Tenant, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
const KS = ["A", "B"] as const;
const hex64 = () => randomUUID().replace(/-/g, "").repeat(2);

describePg("auth_housekeeping(): chat link codes and e-mail checks (0099, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let admin: Db;
  const ten = {} as Record<K, Tenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ({ app, admin } = pgx);
    for (const k of KS) {
      const org = await createOrg(admin, `hc-${k}`);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 1, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    await pgx.adminPool.query(`
      begin; set local session_replication_role = replica;
      delete from notification_destinations; delete from chat_link_codes;
      delete from email_checks; commit;`);
  });

  /** One link code of tenant k whose expiry was `ago` before now. */
  const code = async (k: K, ago: string, used = false): Promise<string> => {
    const id = randomUUID();
    await admin.execute(sql`
      insert into chat_link_codes (id, org_id, user_id, provider, code_hmac, created_at,
                                   expires_at, used_at)
      select ${id}::uuid, ${ten[k].org}::uuid, ${ten[k].user}::uuid, 'telegram', ${hex64()},
             x.e - interval '10 minutes', x.e, case when ${used} then x.e - interval '9 minutes' end
        from (select clock_timestamp() - ${ago}::interval as e) x`);
    return id;
  };
  /** One e-mail check of tenant k whose expiry was `ago` before now. */
  const check = async (k: K, ago: string, used = false, email?: string): Promise<string> => {
    const id = randomUUID();
    await admin.execute(sql`
      insert into email_checks (id, org_id, user_id, email, token_hash, created_at, expires_at,
                                used_at)
      select ${id}::uuid, ${ten[k].org}::uuid, ${ten[k].user}::uuid,
             ${email ?? `${id}@example.com`}, ${hex64()}, x.e - interval '1 hour', x.e,
             case when ${used} then x.e - interval '30 minutes' end
        from (select clock_timestamp() - ${ago}::interval as e) x`);
    return id;
  };
  const left = async (table: "chat_link_codes" | "email_checks") =>
    (await queryRows<{ id: string }>(admin, sql`select id from ${sql.identifier(table)}`))
      .map((r) => r.id)
      .sort();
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
        const c = (e as { code?: unknown }).code;
        if (typeof c === "string") return c;
      }
      return "no sqlstate";
    }
    return "succeeded";
  };

  it("deletes a link code 24 hours after its expiry and not before, used or not, in both tenants", async () => {
    const past: string[] = [];
    const inside: string[] = [];
    for (const k of KS)
      for (const used of [false, true]) {
        past.push(await code(k, "24 hours 1 second", used));
        inside.push(await code(k, "24 hours -1 minute", used));
      }
    // A code that is still open, and one that expired a minute ago.
    inside.push(await code("A", "-5 minutes"), await code("B", "1 minute"));
    const first = await authHousekeeping(app);
    expect([first.chatLinkCodes, first.emailChecks]).toEqual([4, 0]);
    expect(await left("chat_link_codes")).toEqual([...inside].sort());
    for (const id of past) expect(await left("chat_link_codes")).not.toContain(id);
    expect((await authHousekeeping(app)).chatLinkCodes).toBe(0);
  });

  it("deletes a never-used e-mail check 24 hours after its expiry and not before; a used one of any age stays", async () => {
    const past: string[] = [];
    const kept: string[] = [];
    for (const k of KS) {
      past.push(await check(k, "24 hours 1 second"));
      kept.push(await check(k, "24 hours -1 minute"));
      kept.push(await check(k, "24 hours 1 second", true));
      kept.push(await check(k, "48 hours", true));
      kept.push(await check(k, "400 days", true));
    }
    kept.push(await check("A", "-5 minutes"), await check("B", "1 minute"));
    const first = await authHousekeeping(app);
    expect([first.chatLinkCodes, first.emailChecks]).toEqual([0, 2]);
    expect(await left("email_checks")).toEqual([...kept].sort());
    for (const id of past) expect(await left("email_checks")).not.toContain(id);
    expect((await authHousekeeping(app)).emailChecks).toBe(0);
  });

  it("an address confirmed more than 48 hours ago is still a valid destination after the sweep, for A and for B", async () => {
    const save = (k: K, email: string) =>
      withOrg(app, ten[k].org, (tx) =>
        writeNotificationSettings(tx, {
          userId: ten[k].user,
          chatEnabled: false,
          chatCeiling: null,
          destinations: [
            { channel: "email", destination: email, events: ["kill_switch_on"], enabled: true },
          ],
        }),
      );
    for (const k of KS) {
      const email = `ops-${k.toLowerCase()}@example.com`;
      // The real path: started and confirmed by a user of the org, then aged three days.
      const tokenHash = hex64();
      expect(
        await withOrg(app, ten[k].org, (tx) =>
          startEmailCheck(tx, { userId: ten[k].user, email, tokenHash, ttlSeconds: 3600 }),
        ),
      ).toHaveProperty("expiresAt");
      expect(await withOrg(app, ten[k].org, (tx) => confirmEmailCheck(tx, { tokenHash }))).toBe(
        "verified",
      );
      await admin.execute(sql`
        update email_checks set created_at = created_at - interval '72 hours',
               expires_at = expires_at - interval '72 hours', used_at = used_at - interval '72 hours'
         where token_hash = ${tokenHash}`);
      // A second check of the same address that was never confirmed, of the same age.
      await check(k, "71 hours", false, email);
    }
    expect((await authHousekeeping(app)).emailChecks).toBe(2);
    for (const k of KS) {
      const email = `ops-${k.toLowerCase()}@example.com`;
      const saved = await save(k, email);
      expect(saved).not.toBe("invalid_destination");
      expect(typeof saved === "string" ? [] : saved.destinations.map((d) => d.destination)).toEqual(
        [email],
      );
    }
    // The proof is per org: A's confirmed address is not B's.
    expect(await save("B", "ops-a@example.com")).toBe("invalid_destination");
  });

  it("returns seven counts under their names, the two new ones last", async () => {
    await code("A", "30 hours");
    await check("B", "30 hours");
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
    const row = res.rows[0] as Record<string, string>;
    expect([Number(row.chat_link_codes), Number(row.email_checks)]).toEqual([1, 1]);
  });

  it("one call deletes at most 10 000 rows of each table, oldest first; the next call takes the rest", async () => {
    await admin.execute(sql`
      insert into chat_link_codes (id, org_id, user_id, provider, code_hmac, created_at, expires_at)
      select gen_random_uuid(), ${ten.A.org}::uuid, ${ten.A.user}::uuid, 'telegram',
             encode(sha256(('c' || g)::bytea), 'hex'),
             x.e - g * interval '1 second' - interval '10 minutes', x.e - g * interval '1 second'
        from generate_series(1, 10001) g, (select clock_timestamp() - interval '25 hours' as e) x`);
    await admin.execute(sql`
      insert into email_checks (id, org_id, user_id, email, token_hash, created_at, expires_at)
      select gen_random_uuid(), ${ten.B.org}::uuid, ${ten.B.user}::uuid, 'cap@example.com',
             encode(sha256(('e' || g)::bytea), 'hex'),
             x.e - g * interval '1 second' - interval '1 hour', x.e - g * interval '1 second'
        from generate_series(1, 10001) g, (select clock_timestamp() - interval '25 hours' as e) x`);
    const first = await authHousekeeping(app);
    expect([first.chatLinkCodes, first.emailChecks]).toEqual([10_000, 10_000]);
    // The one that is left in each table is the youngest (g = 1).
    const [rest] = await queryRows<{ codes: number; checks: number; youngest: boolean }>(
      admin,
      sql`select (select count(*)::int from chat_link_codes) as codes,
                 (select count(*)::int from email_checks) as checks,
                 (select bool_and(code_hmac = encode(sha256('c1'::bytea), 'hex')) from chat_link_codes)
                   and (select bool_and(token_hash = encode(sha256('e1'::bytea), 'hex')) from email_checks)
                   as youngest`,
    );
    expect(rest).toEqual({ codes: 1, checks: 1, youngest: true });
    const second = await authHousekeeping(app);
    expect([second.chatLinkCodes, second.emailChecks]).toEqual([1, 1]);
  });

  it("only the runtime role runs it, and no role deletes from the two tables directly", async () => {
    await code("A", "30 hours");
    await check("B", "30 hours");
    for (const role of ["levyrail_auth", "levyrail_ops"])
      expect([
        role,
        await sqlstate(as(role, (tx) => tx.execute(sql`select * from auth_housekeeping()`))),
      ]).toEqual([role, "42501"]);
    for (const role of ["levyrail_app", "levyrail_auth", "levyrail_ops"])
      for (const table of ["chat_link_codes", "email_checks"] as const)
        expect([
          role,
          table,
          await sqlstate(as(role, (tx) => tx.execute(sql`delete from ${sql.identifier(table)}`))),
        ]).toEqual([role, table, "42501"]);
    expect([await left("chat_link_codes"), await left("email_checks")].flat()).toHaveLength(2);
    expect(
      await sqlstate(
        as("levyrail_app", (tx) => tx.execute(sql`select * from auth_housekeeping()`)),
      ),
    ).toBe("succeeded");
    expect([await left("chat_link_codes"), await left("email_checks")].flat()).toHaveLength(0);
  });
});
