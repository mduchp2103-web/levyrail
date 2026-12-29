// REAL POSTGRES: review findings on the daily cap and the counted tries of the second sign-in step
// (ADR-041 §2.4 points 5 and 7, §2.7, proposed): the cap event and mail fire once the day count is
// over twenty whatever the 15-minute window says; once per person and day across the sign-in and
// session classes, also in parallel; a refused try leaves nothing to claim; the account rule
// re-checks the holder under the lock. Two accounts and two people wherever tenant data is touched.
import { createHash, randomBytes } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, createMagicLink } from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const sealed = () => randomBytes(60);
const KEY = "connector-v1";
const tenCodes = () => Array.from({ length: 10 }, () => randomBytes(44));
const pgBytes = (b: Buffer[]) => `{${b.map((x) => `"\\\\x${x.toString("hex")}"`).join(",")}}`;
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

describePg(
  "customers' second sign-in step: daily cap and counted-try review fixes (real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let auth: Db;
    let authPool: pg.Pool;
    let n = 0;

    const asAuth = <T extends Record<string, unknown>>(q: SQL) => queryRows<T>(auth, q);
    const one = async <T extends Record<string, unknown>>(q: SQL) => (await asAuth<T>(q))[0];
    const dbStep = async () =>
      Number(
        (
          await one<{ s: string }>(
            sql`select floor(extract(epoch from clock_timestamp()) / 30)::bigint::text as s`,
          )
        )?.s,
      );

    type First = {
      session_id: string | null;
      org_id: string;
      user_id: string;
      person_id: string;
      second_step: string | null;
      ticket_id: string | null;
    };
    const link = async (email: string) => {
      const tokenHash = fresh();
      await queryRows(pgx.admin, sql`delete from magic_link_tokens where email = ${email}`);
      await createMagicLink(auth, {
        email,
        tokenHash,
        ipHmac: hash("ip"),
        ttlSeconds: 900,
        maxLive: 3,
      });
      return tokenHash;
    };
    const first = async (email: string) => {
      const tokenHash = await link(email);
      const ticket = fresh();
      const browser = fresh();
      const secret = fresh();
      const r = await one<First>(
        sql`select * from sign_in_first_step(${tokenHash}, ${secret}, ${hash("ip")}, interval '1 hour',
          1000, 5000000, 'USD', null, ${ticket}, ${browser})`,
      );
      if (r === undefined) throw new Error("no first step");
      return { ...r, ticket, browser, secret };
    };
    const pending = new Map<string, Buffer>();
    const begin = async (sid: string, secret: string) => {
      const b = sealed();
      await asAuth(
        sql`select two_step_begin(${sid}::uuid, ${secret}, ${b}, ${KEY}, null::bigint, null::int)`,
      );
      pending.set(sid, b);
    };
    /** §2.8: the confirming session is replaced; its replacement is kept in `replacedBy`. */
    const replacedBy = new Map<string, { id: string; secret: string }>();
    const confirm = async (sid: string, secret: string, step: number) => {
      const next = fresh();
      const id =
        (
          await one<{ id: string | null }>(
            sql`select two_step_confirm(${sid}::uuid, ${secret}, ${next}, ${pending.get(sid) ?? null}, ${step}::bigint, ${pgBytes(tenCodes())}::bytea[], ${KEY}) as id`,
          )
        )?.id ?? null;
      if (id !== null) replacedBy.set(sid, { id, secret: next });
      return id !== null;
    };
    const tryT = (t: { ticket: string; browser: string }, kind = "app", purpose = "verify") =>
      one<{ status: string; ticket_id: string | null }>(
        sql`select * from second_step_try(${t.ticket}, ${t.browser}, ${purpose}, ${kind})`,
      );
    const finish = async (
      t: { ticket_id: string | null; ticket: string; browser: string },
      step: number | null,
    ) =>
      (await one<{ session_id: string; second_step_via: string }>(
        sql`select * from second_step_finish(${t.ticket_id}::uuid, ${t.ticket}, ${t.browser}, ${step}::bigint,
          null::int, ${fresh()}, ${hash("ip")}, interval '1 hour')`,
      )) ?? null;

    /** A person with the step on, and their first session (made before it was on). */
    const enrolled = async () => {
      const email = `p${++n}-${randomBytes(3).toString("hex")}@example.com`;
      const s = await first(email);
      if (s.session_id === null) throw new Error("held at sign-up");
      await begin(s.session_id, s.secret);
      expect(await confirm(s.session_id, s.secret, await dbStep())).toBe(true);
      const r = replacedBy.get(s.session_id);
      if (r === undefined) throw new Error("not replaced");
      s.session_id = r.id;
      s.secret = r.secret;
      return { email, s, sid: s.session_id };
    };

    const capMails = async (personId: string) =>
      (
        await queryRows<{ kind: string }>(
          pgx.admin,
          sql`select kind from second_step_mails where person_id = ${personId}::uuid
             and kind = 'second_step_cap_reached'`,
        )
      ).length;
    const capEvents = async (personId: string) =>
      queryRows<{ org_id: string }>(
        pgx.admin,
        sql`select e.org_id from auth_events e join users u on u.id = e.user_id
           where u.person_id = ${personId}::uuid and e.kind = 'second_step_cap_reached'
           order by e.org_id`,
      );

    /** Waits until the database clock is at least 3 s away from a window edge of `w` seconds. */
    const awayFromEdge = async (w: number) => {
      for (;;) {
        const r = await one<{ s: string }>(
          sql`select (extract(epoch from clock_timestamp()) % ${w})::float8::text as s`,
        );
        const into = Number(r?.s);
        if (into > 3 && into < w - 3) return;
        await sleep(1000);
      }
    };
    /** Puts `count` tries in the person's current window of `w` seconds in class `cls`. */
    const seed = (cls: string, person: string, w: number, count: number) =>
      queryRows(
        pgx.admin,
        sql`insert into rate_limit_buckets (bucket, window_seconds, window_start, count)
          values (${`${cls}:${person}`}, ${w},
                  to_timestamp(floor(extract(epoch from clock_timestamp()) / ${w}) * ${w}), ${count})
        on conflict (bucket, window_seconds, window_start) do update set count = excluded.count`,
      );
    /** A separate connection: the auth role, or the table owner. */
    const connect = async (asAuthRole: boolean) => {
      const c = new pg.Client(pgx.adminPool.options);
      await c.connect();
      if (asAuthRole) await c.query("set role levyrail_auth");
      return c;
    };

    beforeAll(async () => {
      pgx = await freshPostgres();
      authPool = new pg.Pool({ ...pgx.adminPool.options, max: 6 });
      authPool.on("connect", (client) => {
        void client.query("set role levyrail_auth");
      });
      auth = drizzle(authPool, { schema });
    });
    afterAll(async () => {
      await authPool.end();
      await pgx.close();
    });

    it("a burst inside one 15-minute window that passes twenty a day writes the cap event and mail once", async () => {
      const a = await enrolled();
      const b = await enrolled();
      // The person also has a user in b's account org: two orgs, two events.
      await queryRows(
        pgx.admin,
        sql`insert into users (id, org_id, display_name, person_id) values (gen_random_uuid(), ${b.s.org_id}::uuid, 'A', ${a.s.person_id}::uuid)`,
      );
      await awayFromEdge(900);
      await awayFromEdge(86400);
      const seen: string[] = [];
      let t = await first(a.email);
      for (let i = 0; i < 25; i++) {
        if (i > 0 && i % 5 === 0) t = await first(a.email);
        seen.push((await tryT(t))?.status ?? "none");
      }
      expect(seen.slice(0, 5)).toEqual(Array(5).fill("ok"));
      expect(seen.slice(5)).toEqual(Array(20).fill("throttled"));
      expect(await capMails(a.s.person_id)).toBe(1);
      expect((await capEvents(a.s.person_id)).map((e) => e.org_id).sort()).toEqual(
        [a.s.org_id, b.s.org_id].sort(),
      );
      expect(await capMails(b.s.person_id)).toBe(0);
      expect(await capEvents(b.s.person_id)).toEqual([]);
    });

    it("two parallel tries of one person in the sign-in and session classes write one cap mail", async () => {
      const a = await enrolled();
      const b = await enrolled();
      await awayFromEdge(900);
      await awayFromEdge(86400);
      await seed("second_step", a.s.person_id, 86400, 20);
      await seed("second_step_session", a.s.person_id, 86400, 20);
      const t = await first(a.email);
      const c1 = await connect(true);
      const c2 = await connect(true);
      try {
        await c1.query("begin");
        const r1 = await c1.query<{ status: string }>(
          "select status from second_step_try($1, $2, 'verify', 'app')",
          [t.ticket, t.browser],
        );
        expect(r1.rows[0]?.status).toBe("spent");
        const p2 = c2.query<{ status: string }>(
          "select status from two_step_code_try($1::uuid, $2, 'app')",
          [a.sid, a.s.secret],
        );
        await sleep(500);
        await c1.query("commit");
        const r2 = await p2;
        expect(r2.rows[0]?.status).toBe("spent");
      } finally {
        await c1.end();
        await c2.end();
      }
      expect(await capMails(a.s.person_id)).toBe(1);
      expect(await capEvents(a.s.person_id)).toHaveLength(1);
      expect(await capMails(b.s.person_id)).toBe(0);
    });

    it("a throttled sign-in try leaves nothing to claim: the right step makes no session", async () => {
      const a = await enrolled();
      const b = await enrolled();
      await awayFromEdge(900);
      await seed("second_step", a.s.person_id, 900, 5);
      const t = await first(a.email);
      expect((await tryT(t))?.status).toBe("throttled");
      expect(await finish(t, (await dbStep()) + 1)).toBeNull();
      // Another person's counted try still makes one.
      const u = await first(b.email);
      expect((await tryT(u))?.status).toBe("ok");
      expect((await finish(u, (await dbStep()) + 1))?.second_step_via).toBe("app");
    });

    it("the account rule re-checks the holder under the lock: a handover committed meanwhile ends the right", async () => {
      const a = await enrolled();
      const b = await enrolled();
      const [acct] = await queryRows<{ id: string }>(
        pgx.admin,
        sql`select parent_org_id as id from organizations where id = ${a.s.org_id}::uuid`,
      );
      const step = (await dbStep()) + 1;
      const c1 = await connect(false);
      const c2 = await connect(true);
      let res: string | undefined;
      try {
        await c1.query("begin");
        await c1.query("update organizations set holder_person_id = $1::uuid where id = $2::uuid", [
          b.s.person_id,
          acct?.id,
        ]);
        const p2 = c2.query<{ ok: string }>(
          "select two_step_set_required($1::uuid, $2, true, $3::bigint, null) as ok",
          [a.sid, a.s.secret, step],
        );
        await sleep(500);
        await c1.query("commit");
        res = (await p2).rows[0]?.ok;
      } finally {
        await c1.end();
        await c2.end();
      }
      expect(res).toBe("not_holder");
      const [o] = await queryRows<{ r: boolean }>(
        pgx.admin,
        sql`select require_two_step as r from organizations where id = ${acct?.id}::uuid`,
      );
      expect(o?.r).toBe(false);
    });

    it("a setup try with no live pending secret answers invalid and leaves nothing counted", async () => {
      const { s: holder } = await enrolled();
      const ok = await one<{ ok: string }>(
        sql`select two_step_set_required(${holder.session_id}::uuid, ${holder.secret}, true, ${(await dbStep()) + 1}::bigint, null) as ok`,
      );
      expect(ok?.ok).toBe("ok");
      const member = async () => {
        const email = `m${++n}-${randomBytes(3).toString("hex")}@example.com`;
        const m = await first(email);
        await queryRows(
          pgx.admin,
          sql`insert into users (id, org_id, display_name, person_id) values (gen_random_uuid(), ${holder.org_id}::uuid, 'M', ${m.person_id}::uuid)`,
        );
        const t = await first(email);
        expect(t.second_step).toBe("setup");
        const stored = await one<{ ok: boolean }>(
          sql`select second_step_setup_ticket(${t.ticket}, ${t.browser}, ${sealed()}, ${KEY}) as ok`,
        );
        expect(stored?.ok).toBe(true);
        return t;
      };
      const counted = async (ticket: string) =>
        (
          await queryRows<{ k: string | null; n: number }>(
            pgx.admin,
            sql`select counted_kind as k, tries as n from second_step_tickets where ticket_hash = ${ticket}`,
          )
        )[0];
      const m1 = await member();
      const m2 = await member();
      await queryRows(
        pgx.admin,
        sql`update person_second_steps set pending_at = clock_timestamp() - interval '16 minutes'
           where person_id = ${m1.person_id}::uuid`,
      );
      expect((await tryT(m1, "app", "setup"))?.status).toBe("invalid");
      expect(await counted(m1.ticket)).toEqual({ k: null, n: 1 });
      // The other person's live pending secret: counted.
      expect((await tryT(m2, "app", "setup"))?.status).toBe("ok");
      expect(await counted(m2.ticket)).toEqual({ k: "app", n: 1 });
    });

    it("the cap check is per person: another person's cap mail today does not stop this one's", async () => {
      const a = await enrolled();
      const b = await enrolled();
      await awayFromEdge(900);
      await awayFromEdge(86400);
      await seed("second_step", a.s.person_id, 86400, 20);
      await seed("second_step", b.s.person_id, 86400, 20);
      expect((await tryT(await first(b.email)))?.status).toBe("spent");
      expect(await capMails(b.s.person_id)).toBe(1);
      expect((await tryT(await first(a.email)))?.status).toBe("spent");
      expect(await capMails(a.s.person_id)).toBe(1);
      expect(await capEvents(a.s.person_id)).toHaveLength(1);
      expect(await capEvents(b.s.person_id)).toHaveLength(1);
    });
  },
);
