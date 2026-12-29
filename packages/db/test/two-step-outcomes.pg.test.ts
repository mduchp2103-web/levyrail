// REAL POSTGRES: distinct outcomes of the second-step session functions (ADR-041, proposed), so
// the routes can answer each one: disable and the account rule answer a word, not a boolean; a
// throttled code try names when its window ends (Retry-After); the client switch tells
// `sign_in_again` from a dead session. The order of the checks is unchanged. Two accounts and two
// people wherever tenant data is touched.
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
const KEY = "connector-v1";
const tenCodes = () => Array.from({ length: 10 }, () => randomBytes(44));
const pgBytes = (b: Buffer[]) => `{${b.map((x) => `"\\\\x${x.toString("hex")}"`).join(",")}}`;

describePg("customers' second sign-in step: distinct outcomes (real Postgres)", () => {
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

  /** A new account with its holder signed in (the first step), step off. */
  const signUp = async () => {
    const email = `o${++n}-${randomBytes(3).toString("hex")}@example.com`;
    const tokenHash = fresh();
    await createMagicLink(auth, {
      email,
      tokenHash,
      ipHmac: hash("ip"),
      ttlSeconds: 900,
      maxLive: 3,
    });
    const secret = fresh();
    const r = await one<{ session_id: string | null; org_id: string; person_id: string }>(
      sql`select * from sign_in_first_step(${tokenHash}, ${secret}, ${hash("ip")}, interval '1 hour',
            1000, 5000000, 'USD', null, ${fresh()}, ${fresh()})`,
    );
    if (r?.session_id == null) throw new Error("no session");
    return { sid: r.session_id, secret, org: r.org_id, person: r.person_id };
  };
  /** As signUp, then the step on: the session is the one the confirm made. */
  const enrolled = async () => {
    const s = await signUp();
    const pending = randomBytes(60);
    await asAuth(
      sql`select two_step_begin(${s.sid}::uuid, ${s.secret}, ${pending}, ${KEY}, null, null)`,
    );
    const next = fresh();
    const id = (
      await one<{ id: string | null }>(
        sql`select two_step_confirm(${s.sid}::uuid, ${s.secret}, ${next}, ${pending}, ${await dbStep()}::bigint, ${pgBytes(tenCodes())}::bytea[], ${KEY}) as id`,
      )
    )?.id;
    if (id == null) throw new Error("not enrolled");
    return { ...s, sid: id, secret: next };
  };
  type S = Awaited<ReturnType<typeof enrolled>>;
  const disable = async (s: S, secret: string, step: number | null, rec: number | null = null) =>
    (
      await one<{ o: string }>(
        sql`select two_step_disable(${s.sid}::uuid, ${secret}, ${step}::bigint, ${rec}::int) as o`,
      )
    )?.o;
  const setRequired = async (s: S, required: boolean | null, step: number | null) =>
    (
      await one<{ o: string }>(
        sql`select two_step_set_required(${s.sid}::uuid, ${s.secret}, ${required}::boolean, ${step}::bigint, null) as o`,
      )
    )?.o;
  const stepOn = async (person: string) =>
    (
      await queryRows<{ k: number }>(
        pgx.admin,
        sql`select count(*)::int as k from person_second_steps where person_id = ${person}::uuid and secret_sealed is not null`,
      )
    )[0]?.k;

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 4 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  it("disable answers no_session, wrong_code, required or ok; only ok removes anything, and only the caller's", async () => {
    const a = await enrolled();
    const b = await enrolled();
    // A's session with B's secret: nobody's session.
    expect(await disable(a, b.secret, (await dbStep()) + 1)).toBe("no_session");
    // No code, a code out of the window, a recovery code that does not exist.
    expect(await disable(a, a.secret, null)).toBe("wrong_code");
    expect(await disable(a, a.secret, 9_000_000_000)).toBe("wrong_code");
    expect(await disable(a, a.secret, null, 11)).toBe("wrong_code");
    expect(await stepOn(a.person)).toBe(1);
    // B's account requires the step: refused as required, before any code is claimed.
    expect(await setRequired(b, true, (await dbStep()) + 1)).toBe("ok");
    expect(await disable(b, b.secret, null, 1)).toBe("required");
    const [unused] = await queryRows<{ k: number }>(
      pgx.admin,
      sql`select count(*)::int as k from person_recovery_codes where person_id = ${b.person}::uuid and used_at is null`,
    );
    expect(unused?.k).toBe(10);
    expect(await stepOn(b.person)).toBe(1);
    // A's own code turns A's step off; B's stays on.
    expect(await disable(a, a.secret, (await dbStep()) + 1)).toBe("ok");
    expect(await stepOn(a.person)).toBe(0);
    expect(await stepOn(b.person)).toBe(1);
  });

  it("the account rule answers no_session, invalid, not_holder, wrong_code or ok; another account is not touched", async () => {
    const a = await enrolled();
    const b = await enrolled();
    const accountOf = async (org: string) =>
      (
        await queryRows<{ id: string; r: boolean }>(
          pgx.admin,
          sql`select a.id, a.require_two_step as r from organizations c join organizations a on a.id = c.parent_org_id where c.id = ${org}::uuid`,
        )
      )[0];
    expect(await setRequired({ ...a, secret: b.secret }, true, (await dbStep()) + 1)).toBe(
      "no_session",
    );
    expect(await setRequired(a, null, (await dbStep()) + 1)).toBe("invalid");
    expect(await setRequired(a, true, null)).toBe("wrong_code");
    // A's account handed to B's person: A's holder is no longer the holder.
    const acctA = await accountOf(a.org);
    await queryRows(
      pgx.admin,
      sql`update organizations set holder_person_id = ${b.person}::uuid where id = ${acctA?.id}::uuid`,
    );
    expect(await setRequired(a, true, (await dbStep()) + 1)).toBe("not_holder");
    expect((await accountOf(a.org))?.r).toBe(false);
    // B, in B's own account, sets it; A's account is not touched.
    expect(await setRequired(b, true, (await dbStep()) + 1)).toBe("ok");
    expect((await accountOf(b.org))?.r).toBe(true);
    expect((await accountOf(a.org))?.r).toBe(false);
  });

  it("a throttled code try names the end of its 15-minute window; others carry no retry_at; another person is not throttled", async () => {
    const a = await enrolled();
    const b = await enrolled();
    const tryCode = (s: S) =>
      one<{ status: string; retry_at: Date | string | null; now_: string; end_: string }>(
        sql`select t.status, t.retry_at,
                   extract(epoch from clock_timestamp())::text as now_,
                   extract(epoch from t.retry_at)::text as end_
              from two_step_code_try(${s.sid}::uuid, ${s.secret}, 'app') t`,
      );
    for (let i = 0; i < 5; i++) {
      const r = await tryCode(a);
      expect(r?.status).toBe("ok");
      expect(r?.retry_at).toBeNull();
    }
    const t = await tryCode(a);
    expect(t?.status).toBe("throttled");
    const end = Number(t?.end_);
    const now = Number(t?.now_);
    expect(end % 900).toBe(0);
    expect(end).toBeGreaterThan(now);
    expect(end).toBeLessThanOrEqual(now + 900);
    const other = await tryCode(b);
    expect(other?.status).toBe("ok");
    expect(other?.retry_at).toBeNull();
    // An invalid try (no session) carries none either.
    const bad = await tryCode({ ...a, secret: b.secret });
    expect(bad?.status).toBe("invalid");
    expect(bad?.retry_at).toBeNull();
  });
});
