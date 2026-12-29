// REAL POSTGRES: the tables and functions of customers' second sign-in step (ADR-041, proposed,
// not accepted; coordinator 29/12 item 4). Two accounts, two people. The attack cases of the
// branch's reviews (no session before the second step, counted before compared, the step bound to
// the database clock, recovery never refused by app tries) are here, red against 88a9112f.
import { createHash, randomBytes } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, createMagicLink, withOrg, signInWithMagicLink } from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const sealed = () => randomBytes(60);
const KEY = "connector-v1";
const tenCodes = () => Array.from({ length: 10 }, () => randomBytes(44));
const pgBytes = (b: Buffer[]) => `{${b.map((x) => `"\\\\x${x.toString("hex")}"`).join(",")}}`;

describePg("customers' second sign-in step: tables and functions (real Postgres)", () => {
  let pgx: FreshPostgres;
  let auth: Db;
  let authPool: pg.Pool;
  let n = 0;

  const asAuth = <T extends Record<string, unknown>>(q: SQL) => queryRows<T>(auth, q);
  const one = async <T extends Record<string, unknown>>(q: SQL) => (await asAuth<T>(q))[0];
  const sqlstate = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (e) {
      for (let x: unknown = e; x instanceof Error; x = x.cause) {
        const code = (x as { code?: unknown }).code;
        if (typeof code === "string") return code;
      }
      return "error";
    }
    return "ok";
  };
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
  /** The release before: the old signature. */
  const oldSignIn = async (email: string) =>
    signInWithMagicLink(auth, {
      tokenHash: await link(email),
      sessionSecretHash: fresh(),
      ipHmac: hash("ip"),
      sessionTtlSeconds: 3600,
      signupsPerIpDay: 1000,
      budgetLimitMicros: 5_000_000n,
      budgetCurrency: "USD",
    });
  const live = async (id: string) =>
    (
      await queryRows<{ l: boolean }>(
        pgx.admin,
        sql`select revoked_at is null and expires_at > now() as l from sessions where id = ${id}::uuid`,
      )
    )[0]?.l;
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

  it("no runtime role reads the three tables", async () => {
    for (const table of ["person_second_steps", "person_recovery_codes", "second_step_tickets"]) {
      for (const db of [auth, pgx.app, pgx.worker]) {
        expect(await sqlstate(queryRows(db, sql`select 1 from ${sql.identifier(table)}`))).toBe(
          "42501",
        );
      }
    }
    expect(
      await sqlstate(asAuth(sql`select two_step_claim(gen_random_uuid(), 1, null, now())`)),
    ).toBe("42501");
  });

  it("a person with the step on gets a ticket and no session, no signed_in, no last sign-in; the release before gets nothing", async () => {
    const { email, s } = await enrolled();
    const [before] = await queryRows<{ k: number; at: string | null }>(
      pgx.admin,
      sql`select (select count(*)::int from auth_events where user_id = ${s.user_id}::uuid and kind = 'signed_in') as k,
                 (select last_sign_in_at::text from people where id = ${s.person_id}::uuid) as at`,
    );
    const f = await first(email);
    expect(f.session_id).toBeNull();
    expect(f.second_step).toBe("required");
    expect(f.ticket_id).not.toBeNull();
    expect(await oldSignIn(email)).toBeNull();
    const [after] = await queryRows<{ k: number; at: string | null; s: number }>(
      pgx.admin,
      sql`select (select count(*)::int from auth_events where user_id = ${s.user_id}::uuid and kind = 'signed_in') as k,
                 (select last_sign_in_at::text from people where id = ${s.person_id}::uuid) as at,
                 (select count(*)::int from sessions where person_id = ${s.person_id}::uuid and revoked_at is null) as s`,
    );
    // §2.8: enrolment replaced the first session; the one live session is that replacement.
    expect(after).toEqual({ ...before, s: 1 });
  });

  it("a right step on the ticket makes one session with its second step; the ticket and the step work once", async () => {
    const { email } = await enrolled();
    const f = await first(email);
    const a = await tryT(f);
    expect(a?.status).toBe("ok");
    const step = Number(a?.db_step) + 1;
    const [x, y] = await Promise.all([finish(f, step), finish(f, step)]);
    expect([x, y].filter((r) => r !== null)).toHaveLength(1);
    const made = x ?? y;
    expect(made?.second_step_via).toBe("app");
    expect(await live(made?.session_id ?? "")).toBe(true);
    // The same step on a new ticket: refused.
    const g = await first(email);
    await tryT(g);
    expect(await finish(g, step)).toBeNull();
    // Another browser's cookie: refused.
    const h = await first(email);
    expect((await tryT({ ...h, browser: fresh() }))?.status).toBe("invalid");
    expect(await finish({ ...h, browser: fresh() }, Number(a?.db_step))).toBeNull();
  });

  it("a step far from the database clock is refused and last_step does not move", async () => {
    const { email, s } = await enrolled();
    for (const step of [9_000_000_000, (await dbStep()) + 2880, (await dbStep()) - 2]) {
      const f = await first(email);
      await tryT(f);
      expect(await finish(f, step)).toBeNull();
    }
    const [r] = await queryRows<{ l: string }>(
      pgx.admin,
      sql`select last_step::text as l from person_second_steps where person_id = ${s.person_id}::uuid`,
    );
    expect(Number(r?.l)).toBeLessThanOrEqual((await dbStep()) + 1);
  });

  it("every try counts before the compare: five app tries in 15 minutes, the sixth refused even right; a recovery code still signs in", async () => {
    const { email } = await enrolled();
    // One first step at a time: each drops the address's earlier links.
    const tickets = [];
    for (let i = 0; i < 4; i++) tickets.push(await first(email));
    const statuses = await Promise.all(tickets.flatMap((t) => [tryT(t), tryT(t)]));
    expect(statuses.filter((r) => r?.status === "ok")).toHaveLength(5);
    expect(statuses.filter((r) => r?.status === "throttled")).toHaveLength(3);
    const r = await first(email);
    const a = await tryT(r, "recovery");
    expect(a?.status).toBe("ok");
    const made = await finish({ ...r, ticket_id: a?.ticket_id ?? null }, null, 3);
    expect(made?.second_step_via).toBe("recovery");
    // A recovery code is used once.
    const r2 = await first(email);
    const a2 = await tryT(r2, "recovery");
    expect(await finish({ ...r2, ticket_id: a2?.ticket_id ?? null }, null, 3)).toBeNull();
  });

  it("five tries end a ticket, recovery tries included", async () => {
    const { email } = await enrolled();
    const f = await first(email);
    for (let i = 0; i < 5; i++) expect((await tryT(f, "recovery"))?.status).toBe("ok");
    expect((await tryT(f, "recovery"))?.status).toBe("invalid");
  });

  it("confirm revokes every other session of the person; the confirming one stays", async () => {
    const email = `c${++n}@example.com`;
    const s1 = await first(email);
    const s2 = await first(email);
    await begin(s2.session_id ?? "", s2.secret);
    expect(await confirm(s2.session_id ?? "", s2.secret, await dbStep())).toBe(true);
    expect(await live(s1.session_id ?? "")).toBe(false);
    // §2.8: the confirming session is replaced by one that records the step; the person stays signed in.
    expect(await live(s2.session_id ?? "")).toBe(false);
    expect(await live(replacedBy.get(s2.session_id ?? "")?.id ?? "")).toBe(true);
    const [e] = await queryRows<{ k: string[] }>(
      pgx.admin,
      sql`select array_agg(kind order by kind) as k from auth_events where user_id = ${s2.user_id}::uuid and kind in ('two_step_enabled', 'sessions_revoked')`,
    );
    expect(e?.k).toEqual(["sessions_revoked", "two_step_enabled"]);
  });

  it("setup with the step off needs a session at most 10 minutes old; with it on, a code", async () => {
    const email = `o${++n}@example.com`;
    const s = await first(email);
    // An old session (the guard allows only a revocation; replica role skips it here).
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update sessions set created_at = created_at - interval '11 minutes', signed_in_at = signed_in_at - interval '11 minutes' where id = ${s.session_id}::uuid`,
      );
    });
    expect(await sqlstate(begin(s.session_id ?? "", s.secret))).toBe("LRS10");
    const { s: on } = await enrolled();
    expect(await sqlstate(begin(on.session_id ?? "", on.secret))).toBe("LRS12");
    const [r] = await queryRows<{ a: boolean }>(
      pgx.admin,
      sql`select secret_sealed is not null as a from person_second_steps where person_id = ${on.person_id}::uuid`,
    );
    expect(r?.a).toBe(true);
  });

  it("disable takes a code it claims itself: a session alone removes nothing", async () => {
    const { s } = await enrolled();
    const off = (step: number | null) =>
      one<{ ok: string }>(
        sql`select two_step_disable(${s.session_id}::uuid, ${s.secret}, ${step}::bigint, null) as ok`,
      );
    expect((await off(null))?.ok).toBe("wrong_code");
    expect((await off(9_000_000_000))?.ok).toBe("wrong_code");
    const d = await dbStep();
    expect((await off(d + 1))?.ok).toBe("ok");
    const [r] = await queryRows<{ k: number }>(
      pgx.admin,
      sql`select count(*)::int as k from person_second_steps where person_id = ${s.person_id}::uuid`,
    );
    expect(r?.k).toBe(0);
  });

  it("the account rule: set by its holder with a code; a member with no step gets a setup ticket; another account is not touched", async () => {
    const { s: holder } = await enrolled();
    const [acct] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select parent_org_id as id from organizations where id = ${holder.org_id}::uuid`,
    );
    const setReq = (step: number | null) =>
      one<{ ok: string }>(
        sql`select two_step_set_required(${holder.session_id}::uuid, ${holder.secret}, true, ${step}::bigint, null) as ok`,
      );
    expect((await setReq(null))?.ok).toBe("wrong_code");
    expect((await setReq((await dbStep()) + 1))?.ok).toBe("ok");
    // No runtime role lifts it around the function (guard trigger).
    expect(
      await sqlstate(
        withOrg(pgx.app, acct?.id ?? "", (tx) =>
          tx.execute(
            sql`update organizations set require_two_step = false where id = ${acct?.id}::uuid`,
          ),
        ),
      ),
    ).not.toBe("ok");
    const [still] = await queryRows<{ r: boolean }>(
      pgx.admin,
      sql`select require_two_step as r from organizations where id = ${acct?.id}::uuid`,
    );
    expect(still?.r).toBe(true);
    // A member of the account's client with no step.
    const memberEmail = `m${++n}@example.com`;
    const m = await first(memberEmail);
    await queryRows(
      pgx.admin,
      sql`insert into users (id, org_id, display_name, person_id) values (gen_random_uuid(), ${holder.org_id}::uuid, 'M', ${m.person_id}::uuid)`,
    );
    const again = await first(memberEmail);
    expect(again.session_id).toBeNull();
    expect(again.second_step).toBe("setup");
    // The verify route refuses a setup ticket.
    expect((await tryT(again))?.status).toBe("invalid");
    // A person of another account signs in as before.
    const other = await first(`x${++n}@example.com`);
    expect(other.session_id).not.toBeNull();
    // A disable while the account requires it is refused.
    const off = await one<{ ok: string }>(
      sql`select two_step_disable(${holder.session_id}::uuid, ${holder.secret}, ${(await dbStep()) + 1}::bigint, null) as ok`,
    );
    expect(off?.ok).toBe("required");
  });

  it("a person of A never confirms, disables or reads the step of a person of B", async () => {
    const { s: a } = await enrolled();
    const { s: b } = await enrolled();
    const st = await one<{ enabled: boolean }>(
      sql`select * from two_step_status(${a.session_id}::uuid, ${b.secret})`,
    );
    expect(st).toBeUndefined();
    const off = await one<{ ok: string }>(
      sql`select two_step_disable(${a.session_id}::uuid, ${b.secret}, ${(await dbStep()) + 1}::bigint, null) as ok`,
    );
    expect(off?.ok).toBe("no_session");
    const [r] = await queryRows<{ k: number }>(
      pgx.admin,
      sql`select count(*)::int as k from person_second_steps where person_id in (${a.person_id}::uuid, ${b.person_id}::uuid) and secret_sealed is not null`,
    );
    expect(r?.k).toBe(2);
  });

  it("tries in a session never spend the sign-in allowance; a confirm binds the secret that was compared", async () => {
    const { email, s } = await enrolled();
    for (let i = 0; i < 6; i++) {
      await asAuth(sql`select * from two_step_code_try(${s.session_id}::uuid, ${s.secret}, 'app')`);
    }
    const f = await first(email);
    expect((await tryT(f))?.status).toBe("ok");
    // A setup after the compare replaces the pending secret: the confirm of the old one fails.
    const o = await first(`b${++n}@example.com`);
    const sid = o.session_id ?? "";
    await begin(sid, o.secret);
    const old = pending.get(sid);
    await begin(sid, o.secret);
    const r = await one<{ ok: boolean }>(
      sql`select two_step_confirm(${sid}::uuid, ${o.secret}, ${fresh()}, ${old ?? null}, ${await dbStep()}::bigint, ${pgBytes(tenCodes())}::bytea[], ${KEY}) is not null as ok`,
    );
    expect(r?.ok).toBe(false);
  });

  it("the hourly housekeeping clears a pending secret past 15 minutes and keeps an active one", async () => {
    const { s: on } = await enrolled();
    const o = await first(`h${++n}@example.com`);
    await begin(o.session_id ?? "", o.secret);
    await queryRows(
      pgx.admin,
      sql`update person_second_steps set pending_at = pending_at - interval '16 minutes' where person_id = ${o.person_id}::uuid`,
    );
    await queryRows(pgx.app, sql`select * from auth_housekeeping()`);
    const rows = await queryRows<{ p: string; a: boolean }>(
      pgx.admin,
      sql`select person_id::text as p, secret_sealed is not null as a from person_second_steps
           where person_id in (${o.person_id}::uuid, ${on.person_id}::uuid)`,
    );
    expect(rows).toEqual([{ p: on.person_id, a: true }]);
  });
});
