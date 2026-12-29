// REAL POSTGRES: attacks on the tables and functions of the second sign-in step (ADR-041, proposed),
// written against `1a27be54`. Each case says what must hold; the ones that are red show a hole.
// The fixture is that of two-step-tables.pg.test.ts.
import { createHash, randomBytes } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, createMagicLink, withOrg } from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const sealed = () => randomBytes(60);
const KEY = "connector-v1";
const tenCodes = () => Array.from({ length: 10 }, () => randomBytes(44));
const pgBytes = (b: Buffer[]) => `{${b.map((x) => `"\\\\x${x.toString("hex")}"`).join(",")}}`;

describePg("customers' second sign-in step: attacks (real Postgres)", () => {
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
  const live = async (id: string) =>
    (
      await queryRows<{ l: boolean }>(
        pgx.admin,
        sql`select revoked_at is null and expires_at > now() as l from sessions where id = ${id}::uuid`,
      )
    )[0]?.l;
  const begin = (
    sid: string,
    secret: string,
    step: number | null = null,
    rec: number | null = null,
  ) =>
    asAuth(
      sql`select two_step_begin(${sid}::uuid, ${secret}, ${sealed()}, ${KEY}, ${step}::bigint, ${rec}::int)`,
    );
  /** The call with the pending secret whose code was compared, or with the stored one of the session's person. */
  const confirm = async (
    sid: string,
    secret: string,
    step: number,
    pending?: Buffer,
  ): Promise<boolean | undefined> => {
    const [stored] = await queryRows<{ p: Buffer }>(
      pgx.admin,
      sql`select x.pending_sealed as p from person_second_steps x join sessions s on s.person_id = x.person_id
           where s.id = ${sid}::uuid`,
    );
    // ADR-041 §2.8 (C1, 29/12): confirm replaces the session; the call takes the new secret hash and
    // answers the replacement's id, kept in `replacedBy`.
    const next = fresh();
    const id =
      (
        await one<{ id: string | null }>(
          sql`select two_step_confirm(${sid}::uuid, ${secret}, ${next}, ${pending ?? stored?.p}, ${step}::bigint,
              ${pgBytes(tenCodes())}::bytea[], ${KEY}) as id`,
        )
      )?.id ?? null;
    if (id !== null) replacedBy.set(sid, { id, secret: next });
    return id !== null;
  };
  const replacedBy = new Map<string, { id: string; secret: string }>();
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

  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Holds the person's row, runs `f` while the call of `late` waits for it, then lets go. */
  const whileWaiting = async <T>(
    person: string,
    late: () => Promise<T>,
    f: (c: pg.PoolClient) => Promise<unknown>,
  ) => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select 1 from people where id = $1 for update", [person]);
      const p = late().catch((e: unknown) => e);
      await wait(400);
      await f(c);
      await c.query("commit");
      return await p;
    } finally {
      c.release();
    }
  };
  /** A second live session of the person: signed in with the app. */
  const second = async (email: string) => {
    const f = await first(email);
    const a = await tryT(f);
    const secret = fresh();
    const r = await one<{ session_id: string }>(
      sql`select * from second_step_finish(${f.ticket_id}::uuid, ${f.ticket}, ${f.browser},
            ${Number(a?.db_step) + 1}::bigint, null, ${secret}, ${hash("ip")}, interval '1 hour')`,
    );
    return { id: r?.session_id ?? "", secret };
  };
  const enabled = async (person: string) =>
    (
      await queryRows<{ s: string }>(
        pgx.admin,
        sql`select md5(secret_sealed) as s from person_second_steps where person_id = ${person}::uuid`,
      )
    )[0]?.s ?? null;

  it("1. a session revoked while its `disable` waits for the person's lock turns nothing off", async () => {
    const { email, s } = await enrolled();
    const stolen = await second(email);
    // The intruder's call compared an old recovery code (n = 3). While it waits, the person makes a new set:
    // the old codes are void and every other session is revoked.
    await whileWaiting(
      s.person_id,
      () =>
        asAuth(sql`select two_step_disable(${stolen.id}::uuid, ${stolen.secret}, null, 3) as ok`),
      (c) =>
        c
          .query(
            `with d as (delete from person_recovery_codes where person_id = $1 returning n)
           select count(*) from d`,
            [s.person_id],
          )
          .then(async () => {
            await c.query(
              `insert into person_recovery_codes (person_id, n, code_sealed, key_id, created_at)
             select $1, i, $2, 'connector-v1', now() from generate_series(1, 10) i`,
              [s.person_id, randomBytes(44)],
            );
            await c.query("select two_step_revoke_sessions($1, $2, clock_timestamp())", [
              s.person_id,
              s.session_id,
            ]);
          }),
    );
    expect(await live(stolen.id)).toBe(false);
    expect(await enabled(s.person_id)).not.toBeNull();
  });

  it("2. a confirm turns on the secret whose code was compared, not one that took its place", async () => {
    const s = await first(`swap-${randomBytes(3).toString("hex")}@example.com`);
    const sid = s.session_id ?? "";
    await begin(sid, s.secret);
    // Call (a): the API is given this pending secret and compares the person's code with it.
    const a = await one<{ b: Buffer; p: string }>(
      sql`select pending_sealed as b, md5(pending_sealed) as p from two_step_code_try(${sid}::uuid, ${s.secret}, 'pending')`,
    );
    // A second begin (another tab, or an intruder's fresh session) replaces it before call (b).
    await begin(sid, s.secret);
    const ok = await confirm(sid, s.secret, await dbStep(), a?.b);
    expect(a?.p).toMatch(/^[0-9a-f]{32}$/);
    if (ok === true) expect(await enabled(s.person_id)).toBe(a?.p);
  });

  it("3. a client switch copies the second step to the session it makes", async () => {
    const { email, s } = await enrolled();
    const mine = await second(email);
    const secret = fresh();
    await asAuth(
      sql`select * from switch_session_client(${mine.id}::uuid, ${mine.secret}, ${s.org_id}::uuid, ${secret}, ${hash("ip")})`,
    );
    const [made] = await queryRows<{ via: string | null }>(
      pgx.admin,
      sql`select second_step_via as via from sessions where secret_hash = ${secret}`,
    );
    expect(made).toEqual({ via: "app" });
  });

  it("3b. a switch that runs beside a revocation leaves no live session behind", async () => {
    const { email, s } = await enrolled();
    const stolen = await second(email);
    const secret = fresh();
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select * from switch_session_client($1, $2, $3, $4, $5)", [
        stolen.id,
        stolen.secret,
        s.org_id,
        secret,
        hash("ip"),
      ]);
      // The person's new set of codes revokes every other session; the switch has not committed.
      const codes = asAuth(
        sql`select two_step_new_recovery_codes(${s.session_id}::uuid, ${s.secret}, null, 1, ${pgBytes(tenCodes())}::bytea[], ${KEY})`,
      );
      await wait(400);
      await c.query("commit");
      await codes;
    } finally {
      c.release();
    }
    const [left] = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from sessions where person_id = ${s.person_id}::uuid and revoked_at is null`,
    );
    expect(left?.n).toBe(1);
  });

  it("4. the runtime role cannot lift an account's requirement", async () => {
    const { s } = await enrolled();
    const [acc] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`update organizations set require_two_step = true
          where id = (select parent_org_id from organizations where id = ${s.org_id}::uuid) returning id`,
    );
    await withOrg(pgx.app, acc?.id ?? "", (tx) =>
      tx.execute(
        sql`update organizations set require_two_step = false where id = ${acc?.id ?? ""}::uuid`,
      ),
    ).catch(() => undefined);
    const [now] = await queryRows<{ r: boolean }>(
      pgx.admin,
      sql`select require_two_step as r from organizations where id = ${acc?.id ?? ""}::uuid`,
    );
    expect(now?.r).toBe(true);
  });

  it("5. wrong codes on open tickets leave the person's own settings and new app usable", async () => {
    const { email, s } = await enrolled();
    for (let i = 0; i < 2; i++) {
      const f = await first(email);
      for (let j = 0; j < 3; j++) await tryT(f);
    }
    const r = await one<{ status: string }>(
      sql`select status from two_step_code_try(${s.session_id}::uuid, ${s.secret}, 'app')`,
    );
    expect(r?.status).toBe("ok");
  });

  it("6. a live ticket dies with the app it was made for", async () => {
    const { email, s } = await enrolled();
    const f = await first(email);
    const a = await tryT(f, "recovery");
    // The person replaces the codes in their own session: the ticket's compared code n = 3 is void.
    expect(
      (
        await one<{ ok: boolean }>(
          sql`select two_step_new_recovery_codes(${s.session_id}::uuid, ${s.secret}, ${(await dbStep()) + 1}::bigint,
                null, ${pgBytes(tenCodes())}::bytea[], ${KEY}) as ok`,
        )
      )?.ok,
    ).toBe(true);
    expect(a?.status).toBe("ok");
    expect(await finish(f, null, 3)).toBeNull();
  });
});
