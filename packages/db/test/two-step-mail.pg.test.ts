// REAL POSTGRES: the mails of the second sign-in step (ADR-041 §2.3, §2.4 point 7, §3, proposed).
// Each change writes, in its own transaction, one second_step_mails row for the person (person id
// and kind, no address, no code); the daily cap writes its event and its mail once per person and
// UTC day; erasure takes the person's rows. Two accounts and two people wherever tenant data is
// touched.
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

describePg("customers' second sign-in step: the mail rows (real Postgres)", () => {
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
  const tryT = (t: { ticket: string; browser: string }, kind = "app") =>
    one<{ status: string; ticket_id: string | null }>(
      sql`select * from second_step_try(${t.ticket}, ${t.browser}, 'verify', ${kind})`,
    );

  /** A person who signed up (own account) and has a session; the step is still off. */
  const person = async () => {
    const email = `p${++n}-${randomBytes(3).toString("hex")}@example.com`;
    const s = await first(email);
    if (s.session_id === null) throw new Error("held at sign-up");
    return { email, s, sid: s.session_id };
  };
  const enrolled = async () => {
    const p = await person();
    await begin(p.sid, p.s.secret);
    expect(await confirm(p.sid, p.s.secret, await dbStep())).toBe(true);
    const r = replacedBy.get(p.sid);
    if (r === undefined) throw new Error("not replaced");
    p.sid = r.id;
    p.s.session_id = r.id;
    p.s.secret = r.secret;
    return p;
  };

  /** The person's mail rows, oldest first. */
  const mails = async (personId: string) =>
    (
      await queryRows<{ kind: string }>(
        pgx.admin,
        sql`select kind from second_step_mails where person_id = ${personId}::uuid order by created_at, kind`,
      )
    ).map((r) => r.kind);
  const capEvents = async (personId: string) =>
    queryRows<{ org_id: string; user_id: string }>(
      pgx.admin,
      sql`select e.org_id, e.user_id from auth_events e join users u on u.id = e.user_id
           where u.person_id = ${personId}::uuid and e.kind = 'second_step_cap_reached'
           order by e.org_id`,
    );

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

  it("the table holds a person id, a kind and two times: no address, no code; no runtime role reads it", async () => {
    const cols = await queryRows<{ column_name: string }>(
      pgx.admin,
      sql`select column_name from information_schema.columns where table_name = 'second_step_mails'
           order by ordinal_position`,
    );
    expect(cols.map((c) => c.column_name)).toEqual([
      "id",
      "person_id",
      "kind",
      "created_at",
      "sent_at",
    ]);
    const [g] = await queryRows<{ n: number; rls: boolean }>(
      pgx.admin,
      sql`select (select count(*)::int from (values ('levyrail_app'), ('levyrail_auth'), ('levyrail_ops'), ('public')) r(name)
                   where has_table_privilege(r.name, 'second_step_mails', 'select')
                      or has_table_privilege(r.name, 'second_step_mails', 'insert')) as n,
                 (select relrowsecurity from pg_class where relname = 'second_step_mails') as rls`,
    );
    expect(g).toEqual({ n: 0, rls: true });
    const p = await person();
    await expect(
      queryRows(
        pgx.admin,
        sql`insert into second_step_mails (person_id, kind, created_at) values (${p.s.person_id}::uuid, 'hello', now())`,
      ),
    ).rejects.toThrow();
  });

  it("turning the step on writes one two_step_enabled row for that person, none for another", async () => {
    const a = await enrolled();
    const b = await person();
    expect(await mails(a.s.person_id)).toEqual(["two_step_enabled"]);
    expect(await mails(b.s.person_id)).toEqual([]);
    // A second confirm replaces the app: two_step_replaced.
    // The person's own session needs a claimed code for setup with the step on: use a recovery code.
    const b2 = sealed();
    await asAuth(
      sql`select two_step_begin(${a.sid}::uuid, ${a.s.secret}, ${b2}, ${KEY}, null::bigint, 2::int)`,
    );
    pending.set(a.sid, b2);
    expect(await confirm(a.sid, a.s.secret, (await dbStep()) + 1)).toBe(true);
    expect(await mails(a.s.person_id)).toEqual([
      "two_step_enabled",
      "recovery_code_used",
      "two_step_replaced",
    ]);
  });

  it("new recovery codes, a recovery code used and turning the step off each write their row; the account rule writes none", async () => {
    const a = await enrolled();
    const b = await enrolled();
    const made = await one<{ ok: boolean }>(
      sql`select two_step_new_recovery_codes(${a.sid}::uuid, ${a.s.secret}, ${(await dbStep()) + 1}::bigint,
          null, ${pgBytes(tenCodes())}::bytea[], ${KEY}) as ok`,
    );
    expect(made?.ok).toBe(true);
    expect(await mails(a.s.person_id)).toEqual(["two_step_enabled", "recovery_codes_replaced"]);
    // A recovery code at sign-in.
    const t = await first(a.email);
    expect((await tryT(t, "recovery"))?.status).toBe("ok");
    const fin = await one<{ second_step_via: string }>(
      sql`select * from second_step_finish(${t.ticket_id}::uuid, ${t.ticket}, ${t.browser}, null::bigint,
          4::int, ${fresh()}, ${hash("ip")}, interval '1 hour')`,
    );
    expect(fin?.second_step_via).toBe("recovery");
    expect(await mails(a.s.person_id)).toEqual([
      "two_step_enabled",
      "recovery_codes_replaced",
      "recovery_code_used",
    ]);
    // Off, with a recovery code: its use and the step's end.
    const off = await one<{ ok: boolean }>(
      sql`select two_step_disable(${a.sid}::uuid, ${a.s.secret}, null::bigint, 5::int) as ok`,
    );
    expect(off?.ok).toBe(true);
    expect((await mails(a.s.person_id)).slice(3).sort()).toEqual([
      "recovery_code_used",
      "two_step_disabled",
    ]);
    // The account rule (and the sessions it revokes) writes no mail.
    const before = await mails(b.s.person_id);
    const req = await one<{ ok: boolean }>(
      sql`select two_step_set_required(${b.sid}::uuid, ${b.s.secret}, true, ${(await dbStep()) + 1}::bigint, null) as ok`,
    );
    expect(req?.ok).toBe(true);
    expect(await mails(b.s.person_id)).toEqual(before);
    expect(before).toEqual(["two_step_enabled"]);
  });

  it("an operator reset writes two_step_reset", async () => {
    const a = await enrolled();
    await queryRows(pgx.admin, sql`select two_step_operator_reset(${a.s.person_id}::uuid)`);
    expect(await mails(a.s.person_id)).toEqual(["two_step_enabled", "two_step_reset"]);
  });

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
  const seedDay = (personId: string, count: number) =>
    queryRows(
      pgx.admin,
      sql`insert into rate_limit_buckets (bucket, window_seconds, window_start, count)
          values (${`second_step:${personId}`}, 86400,
                  to_timestamp(floor(extract(epoch from clock_timestamp()) / 86400) * 86400), ${count})
        on conflict (bucket, window_seconds, window_start) do update set count = excluded.count`,
    );

  it("the daily cap: one event per org of the person and one mail, once a day; another person none", async () => {
    const a = await enrolled();
    const b = await enrolled();
    // The person also has a user in b's account org: two orgs, two events.
    await queryRows(
      pgx.admin,
      sql`insert into users (id, org_id, display_name, person_id) values (gen_random_uuid(), ${b.s.org_id}::uuid, 'A', ${a.s.person_id}::uuid)`,
    );
    await awayFromEdge(900);
    await awayFromEdge(86400);
    await seedDay(a.s.person_id, 20);
    await seedDay(b.s.person_id, 19);
    expect((await tryT(await first(a.email)))?.status).toBe("spent");
    expect((await tryT(await first(a.email)))?.status).toBe("spent");
    // In a session too (class second_step_session): still once a day.
    await queryRows(
      pgx.admin,
      sql`insert into rate_limit_buckets (bucket, window_seconds, window_start, count)
          values (${`second_step_session:${a.s.person_id}`}, 86400,
                  to_timestamp(floor(extract(epoch from clock_timestamp()) / 86400) * 86400), 20)`,
    );
    const st = await one<{ status: string }>(
      sql`select status from two_step_code_try(${a.sid}::uuid, ${a.s.secret}, 'app')`,
    );
    expect(st?.status).toBe("spent");
    expect((await tryT(await first(b.email)))?.status).toBe("ok");
    expect((await mails(a.s.person_id)).filter((k) => k === "second_step_cap_reached")).toEqual([
      "second_step_cap_reached",
    ]);
    const ev = await capEvents(a.s.person_id);
    expect(ev.map((e) => e.org_id).sort()).toEqual([a.s.org_id, b.s.org_id].sort());
    expect(await mails(b.s.person_id)).toEqual(["two_step_enabled"]);
    expect(await capEvents(b.s.person_id)).toEqual([]);
    // Yesterday's cap mail does not stop today's.
    await queryRows(
      pgx.admin,
      sql`update second_step_mails set created_at = created_at - interval '1 day'
           where person_id = ${a.s.person_id}::uuid and kind = 'second_step_cap_reached'`,
    );
    expect((await tryT(await first(a.email)))?.status).toBe("spent");
    expect(
      (await mails(a.s.person_id)).filter((k) => k === "second_step_cap_reached"),
    ).toHaveLength(2);
    expect(await capEvents(a.s.person_id)).toHaveLength(4);
  });

  it("erasure removes the person's mail rows; another account keeps its own", async () => {
    const a = await enrolled();
    const b = await enrolled();
    const [o] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select parent_org_id as id from organizations where id = ${a.s.org_id}::uuid`,
    );
    await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [
      o?.id,
    ]);
    const erase = (dry: boolean) =>
      pgx.adminPool.query(
        "select * from erase_account($1::uuid, 'operator one', 'customer request #1', $2)",
        [a.s.person_id, dry],
      );
    await erase(true);
    expect(await mails(a.s.person_id)).toEqual(["two_step_enabled"]);
    await erase(false);
    expect(await mails(a.s.person_id)).toEqual([]);
    expect(await mails(b.s.person_id)).toEqual(["two_step_enabled"]);
  });
});
