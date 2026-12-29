// REAL POSTGRES: review fixes of ADR-041 on `claude/c1-two-step-tables` (C3, C4, 29/12). Two
// accounts, two people, each with two clients:
// 1. §2.8: `confirm` in a session replaces that session with one that records the second step;
// 2. §2.3, §2.8: a session with no `signed_in_at` (made before the migration) counts as too old;
// 3. §2.5: the operator reset revokes every chat identity and unused chat link code of the person;
// 4. §2.3: the window and the daily cap of the session class and of the confirm class.
import { createHash, randomBytes } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  addClientOrg,
  createMagicLink,
  signInWithMagicLink,
  switchSessionClient,
} from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const IP = hash("ip-c1-fixes");
const KEY = "connector-v1";
const tenCodes = () => Array.from({ length: 10 }, () => randomBytes(44));
const pgBytes = (b: Buffer[]) => `{${b.map((x) => `"\\\\x${x.toString("hex")}"`).join(",")}}`;

interface Person {
  sessionId: string;
  secretHash: string;
  personId: string;
  c1: string;
  c2: string;
  account: string;
}

describePg("two-step: review fixes of 29/12 (real Postgres)", () => {
  let pgx: FreshPostgres;
  let auth: Db;
  let authPool: pg.Pool;
  let n = 0;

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

  const admin = <T extends Record<string, unknown>>(q: SQL) => queryRows<T>(pgx.admin, q);
  const one = async <T extends Record<string, unknown>>(q: SQL) => (await queryRows<T>(auth, q))[0];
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

  /** A person signed in (a fresh sign-in), with a second client in their account. */
  const person = async (tag: string): Promise<Person> => {
    const email = `${tag}-${String(++n)}-${randomBytes(3).toString("hex")}@example.com`;
    const tokenHash = fresh();
    await createMagicLink(auth, { email, tokenHash, ipHmac: IP, ttlSeconds: 900, maxLive: 3 });
    const secretHash = fresh();
    const got = await signInWithMagicLink(auth, {
      tokenHash,
      sessionSecretHash: secretHash,
      ipHmac: IP,
      sessionTtlSeconds: 8 * 3600,
      signupsPerIpDay: 1000,
      budgetLimitMicros: 5_000_000n,
      budgetCurrency: "USD",
    });
    if (got === null) throw new Error("no sign-in");
    const c2 = await addClientOrg(auth, {
      sessionId: got.sessionId,
      secretHash,
      name: `Client 2 of ${tag}`,
      maxClients: 3,
      budgetCurrency: "USD",
      budgetLimitMicros: 5_000_000n,
      idempotencyKey: crypto.randomUUID(),
      fingerprint: hash(tag + String(n)),
    });
    if (c2.kind !== "added") throw new Error("no second client");
    const [o] = await admin<{ parent: string; person: string }>(
      sql`select o.parent_org_id as parent, s.person_id as person from organizations o
            join sessions s on s.org_id = o.id where s.id = ${got.sessionId}::uuid`,
    );
    return {
      sessionId: got.sessionId,
      secretHash,
      personId: o?.person ?? "",
      c1: got.orgId,
      c2: c2.orgId,
      account: o?.parent ?? "",
    };
  };
  const begin = async (p: Person) => {
    const b = randomBytes(60);
    await one(
      sql`select two_step_begin(${p.sessionId}::uuid, ${p.secretHash}, ${b}, ${KEY}, null::bigint, null::int)`,
    );
    return b;
  };
  /** `confirm` in a session: the id of the session that replaces it, or null. */
  const confirm = async (p: Person, pending: Buffer, newSecret: string) =>
    (
      await one<{ id: string | null }>(
        sql`select two_step_confirm(${p.sessionId}::uuid, ${p.secretHash}, ${newSecret}, ${pending},
              ${await dbStep()}::bigint, ${pgBytes(tenCodes())}::bytea[], ${KEY}) as id`,
      )
    )?.id ?? null;
  const row = async (id: string) =>
    (
      await admin<{
        org_id: string;
        user_id: string;
        person_id: string;
        secret_hash: string;
        expires_at: string;
        signed_in_at: string | null;
        second_step_at: string | null;
        second_step_via: string | null;
        revoked: boolean;
      }>(
        sql`select org_id, user_id, person_id, secret_hash, expires_at::text, signed_in_at::text,
              second_step_at::text, second_step_via, revoked_at is not null as revoked
              from sessions where id = ${id}::uuid`,
      )
    )[0];
  const nullSignedIn = (id: string) =>
    pgx.adminPool.query(
      `begin; set local session_replication_role = replica;
       update sessions set signed_in_at = null where id = '${id}'; commit;`,
    );

  it("1. confirm replaces the session with one that records the step; a switch into a requiring account then works", async () => {
    const a = await person("conf-a");
    const b = await person("conf-b");
    const before = await row(a.sessionId);
    const bBefore = await row(b.sessionId);
    const pending = await begin(a);
    const newSecret = fresh();
    const made = await confirm(a, pending, newSecret);
    expect(made).toMatch(/^[0-9a-f-]{36}$/);
    if (made === null) return;
    expect(made).not.toBe(a.sessionId);

    const old = await row(a.sessionId);
    expect(old?.revoked).toBe(true);
    const now = await row(made);
    expect(now).toMatchObject({
      org_id: before?.org_id,
      user_id: before?.user_id,
      person_id: before?.person_id,
      secret_hash: newSecret,
      expires_at: before?.expires_at,
      signed_in_at: before?.signed_in_at,
      second_step_via: "app",
      revoked: false,
    });
    expect(now?.second_step_at).not.toBeNull();
    // The other person's session is not touched.
    expect(await row(b.sessionId)).toEqual(bBefore);

    // The old secret names nothing any more; the new one does.
    expect(
      (await one<{ e: boolean }>(sql`select (two_step_status(${a.sessionId}::uuid, ${a.secretHash})).enabled as e`))?.e ?? null, // prettier-ignore
    ).toBeNull();
    expect(
      (await one<{ e: boolean }>(sql`select (two_step_status(${made}::uuid, ${newSecret})).enabled as e`))?.e, // prettier-ignore
    ).toBe(true);

    // A switch into a client of an account that requires the step works with the new session.
    await admin(
      sql`update organizations set require_two_step = true where id = ${a.account}::uuid`,
    );
    const sw = await switchSessionClient(auth, {
      sessionId: made,
      secretHash: newSecret,
      clientOrgId: a.c2,
      newSecretHash: fresh(),
      ipHmac: IP,
    });
    expect(sw.kind).toBe("switched");
  });

  it("1b. confirm refuses a new secret hash that is malformed or the same as the old one, and writes nothing", async () => {
    const a = await person("conf-bad");
    const pending = await begin(a);
    expect(await sqlstate(confirm(a, pending, "nothex"))).toBe("22023");
    expect(await sqlstate(confirm(a, pending, a.secretHash))).toBe("22023");
    expect((await row(a.sessionId))?.revoked).toBe(false);
    const [st] = await admin<{ on: boolean }>(
      sql`select secret_sealed is not null as on from person_second_steps where person_id = ${a.personId}::uuid`,
    );
    expect(st?.on).toBe(false);
  });

  it("2. a session with no signed_in_at is too old for setup, and a switch copies the null", async () => {
    const a = await person("old-a");
    const b = await person("old-b");
    await nullSignedIn(a.sessionId);
    expect(await sqlstate(begin(a))).toBe("LRS10");
    // The other person's fresh session still may.
    expect(await sqlstate(begin(b))).toBe("ok");

    const secret = fresh();
    const sw = await switchSessionClient(auth, {
      sessionId: a.sessionId,
      secretHash: a.secretHash,
      clientOrgId: a.c2,
      newSecretHash: secret,
      ipHmac: IP,
    });
    expect(sw.kind).toBe("switched");
    if (sw.kind !== "switched") return;
    expect((await row(sw.sessionId))?.signed_in_at).toBeNull();
    expect(
      await sqlstate(
        one(
          sql`select two_step_begin(${sw.sessionId}::uuid, ${secret}, ${randomBytes(60)}, ${KEY}, null::bigint, null::int)`,
        ),
      ),
    ).toBe("LRS10");
  });

  it("2b. a recovery session with no signed_in_at needs a code for setup", async () => {
    const a = await person("old-rec");
    await begin(a);
    const pending = (
      await admin<{ p: Buffer }>(
        sql`select pending_sealed as p from person_second_steps where person_id = ${a.personId}::uuid`,
      )
    )[0]?.p;
    if (pending === undefined) throw new Error("no pending");
    const made = await confirm(a, pending, fresh());
    if (made === null) throw new Error("no confirm");
    await pgx.adminPool.query(
      `begin; set local session_replication_role = replica;
       update sessions set signed_in_at = null, second_step_via = 'recovery' where id = '${made}'; commit;`,
    );
    const secret = (await row(made))?.secret_hash ?? "";
    expect(
      await sqlstate(
        one(
          sql`select two_step_begin(${made}::uuid, ${secret}, ${randomBytes(60)}, ${KEY}, null::bigint, null::int)`,
        ),
      ),
    ).toBe("LRS12");
  });

  it("3. the operator reset revokes the person's chat identities and unused link codes in every organization, not another's", async () => {
    const a = await person("chat-a");
    const b = await person("chat-b");
    // A has a user in both clients (the second through the switch's targets).
    const seed = async (p: Person, org: string) => {
      const [u] = await admin<{ id: string }>(
        sql`select id from users where person_id = ${p.personId}::uuid and org_id = ${org}::uuid`,
      );
      if (u === undefined) throw new Error("no user");
      const live = crypto.randomUUID();
      const pend = crypto.randomUUID();
      await admin(sql`insert into chat_identities (id, org_id, user_id, provider, external_id, destination,
                        destination_label, state, linked_at)
                      values (${live}::uuid, ${org}::uuid, ${u.id}::uuid, 'telegram', ${randomBytes(6).toString("hex")}, '1', 'x', 'pending', now()),
                             (${pend}::uuid, ${org}::uuid, ${u.id}::uuid, 'slack', ${randomBytes(6).toString("hex")}, '2', 'y', 'pending', now())`); // prettier-ignore
      await admin(
        sql`update chat_identities set state = 'live', confirmed_at = now() where id = ${live}::uuid`,
      );
      await admin(sql`insert into chat_link_codes (id, org_id, user_id, provider, code_hmac, created_at, expires_at)
                      values (gen_random_uuid(), ${org}::uuid, ${u.id}::uuid, 'telegram', ${fresh()}, now(), now() + interval '5 minutes')`); // prettier-ignore
    };
    const orgsOf = async (p: Person) =>
      (
        await admin<{ org: string }>(
          sql`select org_id as org from users where person_id = ${p.personId}::uuid`,
        )
      ).map((r) => r.org);
    for (const p of [a, b]) for (const org of await orgsOf(p)) await seed(p, org);
    expect((await orgsOf(a)).length).toBeGreaterThanOrEqual(2);
    const state = async (p: Person) =>
      (
        await admin<{ k: string }>(
          sql`select (select count(*) from chat_identities i join users u on u.id = i.user_id
                       where u.person_id = ${p.personId}::uuid and i.state <> 'revoked')::text || '/' ||
                     (select count(*) from chat_link_codes l join users u on u.id = l.user_id
                       where u.person_id = ${p.personId}::uuid and l.used_at is null)::text as k`,
        )
      )[0]?.k;
    const bBefore = await state(b);
    expect(await state(a)).not.toBe("0/0");

    await admin(sql`select two_step_operator_reset(${a.personId}::uuid)`);
    expect(await state(a)).toBe("0/0");
    expect(await state(b)).toBe(bBefore);
    const [revoked] = await admin<{ ok: boolean }>(
      sql`select bool_and(i.revoked_at is not null) as ok from chat_identities i join users u on u.id = i.user_id
            where u.person_id = ${a.personId}::uuid`,
    );
    expect(revoked?.ok).toBe(true);
  });

  /** One counted try of the class, as the API makes it: the status. */
  const tryCode = async (p: Person, kind: "app" | "pending") =>
    (
      await one<{ status: string }>(
        sql`select status from two_step_code_try(${p.sessionId}::uuid, ${p.secretHash}, ${kind})`,
      )
    )?.status;
  const setCount = (cls: string, p: Person, window: number, count: number) =>
    admin(
      sql`update rate_limit_buckets set count = ${count}
            where bucket = ${`${cls}:${p.personId}`} and window_seconds = ${window}`,
    );

  it("4a. the session class: the sixth try in 15 minutes is throttled, the 21st of the day spent; per person", async () => {
    const a = await person("cap-a");
    const b = await person("cap-b");
    expect(await tryCode(a, "app")).toBe("ok");
    await setCount("second_step_session", a, 900, 5);
    expect(await tryCode(a, "app")).toBe("throttled");
    expect(await tryCode(b, "app")).toBe("ok");
    // A window that has passed (15 minutes ago) does not count.
    await admin(
      sql`update rate_limit_buckets set window_start = window_start - interval '15 minutes'
            where bucket = ${`second_step_session:${a.personId}`} and window_seconds = 900`,
    );
    expect(await tryCode(a, "app")).toBe("ok");
    // The day: 20 tries spread over windows, the 21st is spent.
    await setCount("second_step_session", a, 86400, 20);
    await admin(
      sql`delete from rate_limit_buckets where bucket = ${`second_step_session:${a.personId}`} and window_seconds = 900`,
    );
    expect(await tryCode(a, "app")).toBe("spent");
    expect(await tryCode(b, "app")).toBe("ok");
  });

  it("4b. the confirm class: the sixth try in 15 minutes is throttled; 25 in a day across windows are allowed", async () => {
    const a = await person("conf-cap-a");
    const b = await person("conf-cap-b");
    expect(await tryCode(a, "pending")).toBe("ok");
    await setCount("second_step_confirm", a, 900, 5);
    expect(await tryCode(a, "pending")).toBe("throttled");
    expect(await tryCode(b, "pending")).toBe("ok");
    await admin(
      sql`delete from rate_limit_buckets where bucket = ${`second_step_confirm:${a.personId}`} and window_seconds = 900`,
    );
    await setCount("second_step_confirm", a, 86400, 24);
    expect(await tryCode(a, "pending")).toBe("ok");
    const [day] = await admin<{ c: number }>(
      sql`select count as c from rate_limit_buckets where bucket = ${`second_step_confirm:${a.personId}`} and window_seconds = 86400`,
    );
    expect(day?.c).toBe(25);
  });
});
