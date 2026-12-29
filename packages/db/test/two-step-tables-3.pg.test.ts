// REAL POSTGRES: review findings on the second sign-in step (ADR-041, proposed): a finish or a
// setup confirm needs a try counted on that ticket of the kind it claims; a new set of recovery
// codes ends the person's live tickets; the per-15-minute and daily limits of the sign-in class.
// Two accounts and two people wherever tenant data is touched.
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

describePg(
  "customers' second sign-in step: counted tries, ticket ends and limits (real Postgres)",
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
    /** The first step of this release: a session, or a ticket (with its hash and cookie hash). */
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
    const begin = async (
      sid: string,
      secret: string,
      step: number | null = null,
      rec: number | null = null,
    ) => {
      const b = sealed();
      const r = await asAuth(
        sql`select two_step_begin(${sid}::uuid, ${secret}, ${b}, ${KEY}, ${step}::bigint, ${rec}::int)`,
      );
      pending.set(sid, b);
      return r;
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
      one<{ status: string; ticket_id: string | null; db_step: string | null }>(
        sql`select * from second_step_try(${t.ticket}, ${t.browser}, ${purpose}, ${kind})`,
      );
    const finish = async (
      t: { ticket_id: string | null; ticket: string; browser: string },
      step: number | null,
      rec: number | null = null,
    ) =>
      (await one<{ session_id: string; second_step_via: string }>(
        sql`select * from second_step_finish(${t.ticket_id}::uuid, ${t.ticket}, ${t.browser}, ${step}::bigint,
            ${rec}::int, ${fresh()}, ${hash("ip")}, interval '1 hour')`,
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
      return { email, s };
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

    /** The person's sign-in bucket rows. */
    const bucket = (person: string) => `second_step:${person}`;
    /** Waits until the database clock is at least 3 s away from a window edge of `w` seconds. */
    const awayFromEdge = async (w: number) => {
      for (;;) {
        const r = await one<{ s: string }>(
          sql`select (extract(epoch from clock_timestamp()) % ${w})::float8::text as s`,
        );
        const into = Number(r?.s);
        if (into > 3 && into < w - 3) return;
        await new Promise((res) => setTimeout(res, 1000));
      }
    };
    /** Puts `count` tries in the person's current window of `w` seconds (as two_step_count keys it). */
    const seed = (person: string, w: number, count: number, back = 0) =>
      queryRows(
        pgx.admin,
        sql`insert into rate_limit_buckets (bucket, window_seconds, window_start, count)
            values (${bucket(person)}, ${w},
                    to_timestamp(floor(extract(epoch from clock_timestamp()) / ${w}) * ${w}) - make_interval(secs => ${back}),
                    ${count})
          on conflict (bucket, window_seconds, window_start) do update set count = excluded.count`,
      );
    const clearBuckets = (person: string) =>
      queryRows(pgx.admin, sql`delete from rate_limit_buckets where bucket = ${bucket(person)}`);

    /** An account whose holder has the step and requires it, and a member of its client with none. */
    const setupTicket = async () => {
      const { s: holder } = await enrolled();
      const ok = await one<{ ok: string }>(
        sql`select two_step_set_required(${holder.session_id}::uuid, ${holder.secret}, true, ${(await dbStep()) + 1}::bigint, null) as ok`,
      );
      expect(ok?.ok).toBe("ok");
      const memberEmail = `m${++n}-${randomBytes(3).toString("hex")}@example.com`;
      const m = await first(memberEmail);
      await queryRows(
        pgx.admin,
        sql`insert into users (id, org_id, display_name, person_id) values (gen_random_uuid(), ${holder.org_id}::uuid, 'M', ${m.person_id}::uuid)`,
      );
      const t = await first(memberEmail);
      expect(t.second_step).toBe("setup");
      const b = sealed();
      const stored = await one<{ ok: boolean }>(
        sql`select second_step_setup_ticket(${t.ticket}, ${t.browser}, ${b}, ${KEY}) as ok`,
      );
      expect(stored?.ok).toBe(true);
      return { ...t, pendingSealed: b };
    };
    const confirmTicket = async (
      t: { ticket_id: string | null; ticket: string; browser: string; pendingSealed: Buffer },
      step: number,
    ) =>
      (await one<{ session_id: string }>(
        sql`select * from second_step_confirm_ticket(${t.ticket_id}::uuid, ${t.ticket}, ${t.browser},
            ${t.pendingSealed}, ${step}::bigint, ${pgBytes(tenCodes())}::bytea[], ${KEY}, ${fresh()},
            ${hash("ip")}, interval '1 hour')`,
      )) ?? null;

    it("a finish with no counted try on the ticket makes no session", async () => {
      const { email } = await enrolled();
      const f = await first(email);
      expect(await finish(f, (await dbStep()) + 1)).toBeNull();
      // Nor a recovery code.
      const g = await first(email);
      expect(await finish(g, null, 4)).toBeNull();
      // The same ticket after a counted app try: one session.
      expect((await tryT(g))?.status).toBe("ok");
      expect((await finish(g, (await dbStep()) + 1))?.second_step_via).toBe("app");
    });

    it("a counted try allows only a claim of its own kind", async () => {
      const { email } = await enrolled();
      const f = await first(email);
      expect((await tryT(f, "recovery"))?.status).toBe("ok");
      expect(await finish(f, (await dbStep()) + 1)).toBeNull();
      const g = await first(email);
      expect((await tryT(g, "app"))?.status).toBe("ok");
      expect(await finish(g, null, 5)).toBeNull();
      const h = await first(email);
      expect((await tryT(h, "app"))?.status).toBe("ok");
      expect((await finish(h, (await dbStep()) + 1))?.second_step_via).toBe("app");
      const r = await first(email);
      expect((await tryT(r, "recovery"))?.status).toBe("ok");
      expect((await finish(r, null, 6))?.second_step_via).toBe("recovery");
    });

    it("one counted try allows one finish attempt: a wrong claim spends it", async () => {
      const { email } = await enrolled();
      const f = await first(email);
      expect((await tryT(f))?.status).toBe("ok");
      expect(await finish(f, 9_000_000_000)).toBeNull();
      expect(await finish(f, (await dbStep()) + 1)).toBeNull();
      // A new counted try on the same ticket allows one more.
      expect((await tryT(f))?.status).toBe("ok");
      expect((await finish(f, (await dbStep()) + 1))?.second_step_via).toBe("app");
    });

    it("a setup confirm needs a counted app try on that ticket; once counted, one confirm", async () => {
      const t = await setupTicket();
      expect(await confirmTicket(t, await dbStep())).toBeNull();
      expect((await tryT(t, "app", "setup"))?.status).toBe("ok");
      expect(await confirmTicket(t, 9_000_000_000)).toBeNull();
      expect(await confirmTicket(t, await dbStep())).toBeNull();
      expect((await tryT(t, "app", "setup"))?.status).toBe("ok");
      expect(await confirmTicket(t, await dbStep())).not.toBeNull();
    });

    it("a new set of recovery codes ends the person's live sign-in tickets, not another person's", async () => {
      const { email: ea, s: a } = await enrolled();
      const { email: eb } = await enrolled();
      const ta = await first(ea);
      const tb = await first(eb);
      const made = await one<{ ok: boolean }>(
        sql`select two_step_new_recovery_codes(${a.session_id}::uuid, ${a.secret}, ${(await dbStep()) + 1}::bigint,
            null, ${pgBytes(tenCodes())}::bytea[], ${KEY}) as ok`,
      );
      expect(made?.ok).toBe(true);
      expect((await tryT(ta))?.status).toBe("invalid");
      const [k] = await queryRows<{ c: boolean }>(
        pgx.admin,
        sql`select consumed_at is not null as c from second_step_tickets where ticket_hash = ${ta.ticket}`,
      );
      expect(k?.c).toBe(true);
      expect((await tryT(tb))?.status).toBe("ok");
    });

    it("five sign-in tries per 15-minute window: the sixth is throttled, a window 16 minutes old no longer counts", async () => {
      const { email: ea, s: a } = await enrolled();
      const { email: eb, s: b } = await enrolled();
      await awayFromEdge(900);
      const t1 = await first(ea);
      for (let i = 0; i < 5; i++) expect((await tryT(t1))?.status).toBe("ok");
      const t2 = await first(ea);
      expect((await tryT(t2))?.status).toBe("throttled");
      // Another person is not touched.
      expect((await tryT(await first(eb)))?.status).toBe("ok");
      await queryRows(
        pgx.admin,
        sql`update rate_limit_buckets set window_start = window_start - interval '16 minutes'
           where bucket = ${bucket(a.person_id)} and window_seconds = 900`,
      );
      expect((await tryT(t2))?.status).toBe("ok");
      await clearBuckets(a.person_id);
      await clearBuckets(b.person_id);
    });

    it("the 15-minute window is keyed as 900 s: five in the current window throttle, five in the window before do not", async () => {
      const { email: ea, s: a } = await enrolled();
      const { email: eb, s: b } = await enrolled();
      await awayFromEdge(900);
      await seed(a.person_id, 900, 5);
      await seed(b.person_id, 900, 5, 900);
      expect((await tryT(await first(ea)))?.status).toBe("throttled");
      expect((await tryT(await first(eb)))?.status).toBe("ok");
      await clearBuckets(a.person_id);
      await clearBuckets(b.person_id);
    });

    it("twenty sign-in tries a day: the 21st is spent even in a fresh 15-minute window; the 20th passes", async () => {
      const { email: ea, s: a } = await enrolled();
      const { email: eb, s: b } = await enrolled();
      await awayFromEdge(900);
      await awayFromEdge(86400);
      await seed(a.person_id, 86400, 20);
      await seed(b.person_id, 86400, 19);
      expect((await tryT(await first(ea)))?.status).toBe("spent");
      expect((await tryT(await first(eb)))?.status).toBe("ok");
      // Yesterday's twenty do not count today.
      await clearBuckets(a.person_id);
      await seed(a.person_id, 86400, 20, 86400);
      expect((await tryT(await first(ea)))?.status).toBe("ok");
      await clearBuckets(a.person_id);
      await clearBuckets(b.person_id);
    });

    type Tried = {
      status: string;
      person_id: string | null;
      retry_at: Date | string | null;
      now_: string;
      end_: string | null;
    };
    const tryP = (t: { ticket: string; browser: string }, kind = "app", purpose = "verify") =>
      one<Tried>(
        sql`select t.status, t.person_id, t.retry_at,
                   extract(epoch from clock_timestamp())::text as now_,
                   extract(epoch from t.retry_at)::text as end_
              from second_step_try(${t.ticket}, ${t.browser}, ${purpose}, ${kind}) t`,
      );

    it("a ticket try names the ticket's person once the ticket is live for that browser, and nobody otherwise", async () => {
      const { email: ea, s: a } = await enrolled();
      const { email: eb, s: b } = await enrolled();
      expect(a.org_id).not.toBe(b.org_id);
      const ta = await first(ea);
      const tb = await first(eb);
      expect(await tryP(ta)).toMatchObject({
        status: "ok",
        person_id: a.person_id,
        retry_at: null,
      });
      expect(await tryP(tb, "recovery")).toMatchObject({ status: "ok", person_id: b.person_id });
      // Another browser's cookie, another person's cookie, an unknown ticket, the wrong purpose,
      // a malformed hash: one refusal, no person.
      for (const t of [
        { ticket: ta.ticket, browser: fresh() },
        { ticket: ta.ticket, browser: tb.browser },
        { ticket: fresh(), browser: ta.browser },
        { ticket: "x", browser: ta.browser },
      ]) {
        expect(await tryP(t)).toMatchObject({ status: "invalid", person_id: null, retry_at: null });
      }
      expect(await tryP(ta, "app", "setup")).toMatchObject({ status: "invalid", person_id: null });
      // A ticket spent by its five tries names nobody.
      const tc = await first(ea);
      for (let i = 0; i < 5; i++) await tryP(tc, "recovery");
      expect(await tryP(tc, "recovery")).toMatchObject({ status: "invalid", person_id: null });
      // A setup ticket names its member.
      const st = await setupTicket();
      expect(await tryP(st, "app", "setup")).toMatchObject({
        status: "ok",
        person_id: st.person_id,
      });
      await clearBuckets(a.person_id);
      await clearBuckets(b.person_id);
    });

    it("a throttled ticket try names its person and the end of its 15-minute window; spent and ok carry no retry_at", async () => {
      const { email: ea, s: a } = await enrolled();
      const { email: eb, s: b } = await enrolled();
      await awayFromEdge(900);
      await awayFromEdge(86400);
      await seed(a.person_id, 900, 5);
      await seed(b.person_id, 86400, 20);
      const t = await tryP(await first(ea));
      expect(t).toMatchObject({ status: "throttled", person_id: a.person_id });
      const end = Number(t?.end_);
      const now = Number(t?.now_);
      expect(end % 900).toBe(0);
      expect(end).toBeGreaterThan(now);
      expect(end).toBeLessThanOrEqual(now + 900);
      expect(await tryP(await first(eb))).toMatchObject({
        status: "spent",
        person_id: b.person_id,
        retry_at: null,
      });
      await clearBuckets(a.person_id);
      await clearBuckets(b.person_id);
    });

    it("the daily cap spent and the 15-minute window over: throttled (§2.4 point 7), with its retry_at", async () => {
      const { email: ea, s: a } = await enrolled();
      const { email: eb, s: b } = await enrolled();
      await awayFromEdge(900);
      await awayFromEdge(86400);
      await seed(a.person_id, 86400, 20);
      await seed(a.person_id, 900, 5);
      await seed(b.person_id, 86400, 20);
      const t = await tryP(await first(ea));
      expect(t?.status).toBe("throttled");
      expect(t?.retry_at).not.toBeNull();
      expect((await tryP(await first(eb)))?.status).toBe("spent");
      await clearBuckets(a.person_id);
      await clearBuckets(b.person_id);
    });

    it("second_step_setup_person names the person of a live setup ticket for its browser, counts nothing and changes nothing", async () => {
      const ta = await setupTicket();
      const tb = await setupTicket();
      expect(ta.org_id).not.toBe(tb.org_id);
      const who = async (ticket: string, browser: string) =>
        (
          await one<{ p: string | null }>(
            sql`select second_step_setup_person(${ticket}, ${browser}) as p`,
          )
        )?.p ?? null;
      const state = async (t: { ticket: string; person_id: string }) =>
        (
          await queryRows<{ tries: number; kind: string | null; buckets: number }>(
            pgx.admin,
            sql`select k.tries, k.counted_kind as kind,
                       (select count(*)::int from rate_limit_buckets b
                         where b.bucket like '%' || ${t.person_id}) as buckets
                  from second_step_tickets k where k.ticket_hash = ${t.ticket}`,
          )
        )[0];
      const before = await state(ta);
      expect(await who(ta.ticket, ta.browser)).toBe(ta.person_id);
      expect(await who(tb.ticket, tb.browser)).toBe(tb.person_id);
      expect(await state(ta)).toEqual(before);
      // Another browser, another person's cookie, an unknown or malformed ticket: nobody.
      expect(await who(ta.ticket, fresh())).toBeNull();
      expect(await who(ta.ticket, tb.browser)).toBeNull();
      expect(await who(fresh(), ta.browser)).toBeNull();
      expect(await who("x", ta.browser)).toBeNull();
      // A verify ticket is not a setup ticket.
      const { email } = await enrolled();
      const v = await first(email);
      expect(v.second_step).toBe("required");
      expect(await who(v.ticket, v.browser)).toBeNull();
      // An expired ticket, and a ticket whose person has since turned the step on: nobody.
      await queryRows(
        pgx.admin,
        sql`update second_step_tickets set created_at = clock_timestamp() - interval '10 minutes',
                                           expires_at = clock_timestamp() - interval '1 second'
             where ticket_hash = ${tb.ticket}`,
      );
      expect(await who(tb.ticket, tb.browser)).toBeNull();
      expect((await tryT(ta, "app", "setup"))?.status).toBe("ok");
      expect(await confirmTicket(ta, await dbStep())).not.toBeNull();
      expect(await who(ta.ticket, ta.browser)).toBeNull();
      await clearBuckets(ta.person_id);
      await clearBuckets(tb.person_id);
    });
  },
);
