// REAL POSTGRES, ADR-041 (proposed) §2.3, §2.5, §2.7, §2.8: the signed-in half of the second step over
// the functions of migration 0206. Every case has two accounts A and B, each from a real first
// sign-in, each client with two sites. After every case no code, secret or session secret that was
// typed or shown is in a log line or in the body of a refusal.
import { createHash, randomBytes, randomInt } from "node:crypto";
import {
  type Db,
  addClientOrg,
  cmsSites,
  createMagicLink,
  signInWithMagicLink,
} from "@levyrail/db";
import {
  SecondStepConfirmResponse,
  SecondStepRecoveryCodesResponse,
  SecondStepSetupResponse,
  SecondStepStatus,
} from "@levyrail/contracts/api";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import * as schema from "../../../packages/db/src/schema.js";
import { FakeEmailSender } from "../src/auth/email-sender.js";
import { fakeHumanCheck } from "../src/auth/human-check.js";
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { type SecondStepStore, dbSecondStepStore } from "../src/auth/second-step/store.js";
import { base32Decode, totpCode } from "../src/auth/totp.js";
import { dbClientsStore } from "../src/db-clients-store.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const KEY = { id: "k1", key: Buffer.alloc(32, 9) };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

const STATUS = ["GET", "/v1/auth/second-step"] as const;
const SETUP = ["POST", "/v1/auth/second-step/setup"] as const;
const CONFIRM = ["POST", "/v1/auth/second-step/confirm"] as const;
const DISABLE = ["POST", "/v1/auth/second-step/disable"] as const;
const CODES = ["POST", "/v1/auth/second-step/recovery-codes"] as const;
const REQUIRE = ["PUT", "/v1/account/two-step-requirement"] as const;
const SWITCH = ["POST", "/v1/session/client"] as const;
type Route = readonly [string, string];

interface Signed {
  id: string;
  cookie: string;
  csrf: string;
}
interface Person {
  org: string;
  account: string;
  person: string;
  s: Signed;
}
interface Enrolled extends Person {
  secret: string;
  recovery: string[];
  before: Signed;
}
const sealed = (id: string, secret: string): Signed => ({
  id,
  cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
  csrf: csrfToken(SECRET, id),
});

describePg("the second-step routes of a signed-in person (ADR-041, real Postgres)", () => {
  let pgx: FreshPostgres;
  let authPool: pg.Pool;
  let authDb: Db;
  let store: SecondStepStore;
  let app: ReturnType<typeof createApp>;
  let n = 0;
  /** Everything secret of the case, every log line and every refused body. */
  let secrets: string[] = [];
  let logs: string[] = [];
  let refusals: string[] = [];

  /** An error as a careless logger would print it: every own field, and its causes. */
  const text = (e: unknown): string =>
    e instanceof Error
      ? `${e.message} ${JSON.stringify(Object.entries(e))} ${text(e.cause)}`
      : JSON.stringify(e);
  const makeApp = (o: { store?: SecondStepStore; key?: typeof KEY | null } = {}) =>
    createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      logger: {
        error: (m, e) => void logs.push(e === undefined ? m : `${m} ${text(e)}`),
        info: (m) => void logs.push(m),
      },
      secondStep: {
        store: o.store ?? store,
        key: o.key === undefined ? KEY : o.key,
        issuer: "Levyrail (staging)",
      },
    });

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 10 });
    authPool.on("error", () => undefined);
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    authDb = drizzle(authPool, { schema });
    store = dbSecondStepStore(authDb);
    app = makeApp();
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });
  beforeEach(async () => {
    [secrets, logs, refusals] = [[], [], []];
    // The tries are counted in fixed windows of 15 minutes: a case does not straddle two of them.
    const left = 900 - ((Date.now() / 1000) % 900);
    if (left < 15) await new Promise((r) => setTimeout(r, (left + 1) * 1000));
  });
  afterEach(() => {
    const said = [...logs, ...refusals].join("\n");
    for (const s of secrets) expect(said.includes(s), "a secret in a log or a refusal").toBe(false);
  });

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  const call = async (
    [method, path]: Route,
    s: Signed,
    body?: unknown,
    on: ReturnType<typeof createApp> = app,
  ) => {
    const typed = (body as { code?: unknown } | undefined)?.code;
    if (typeof typed === "string" && typed.length >= 6) secrets.push(typed);
    const r = await on.request(path, {
      method,
      headers: {
        Cookie: s.cookie,
        "X-CSRF-Token": s.csrf,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const raw = await r.text();
    if (r.status !== 200) refusals.push(raw);
    return { status: r.status, headers: r.headers, json: JSON.parse(raw) as { code?: string } };
  };
  const refused = async (p: ReturnType<typeof call>) => {
    const r = await p;
    return [r.status, r.json.code];
  };
  const INVALID = [400, "invalid_second_step"];

  /** A real first sign-in: a new account, its first client and two sites. */
  const signUp = async (tag: string): Promise<Person> => {
    const email = `${tag}-${String(++n)}@example.com`;
    const tokenHash = hash(randomBytes(16).toString("hex"));
    await createMagicLink(authDb, {
      email,
      tokenHash,
      ipHmac: hash("ip"),
      ttlSeconds: 900,
      maxLive: 3,
    });
    const { secret, secretHash } = newSessionSecret();
    secrets.push(secret, secretHash);
    const got = await signInWithMagicLink(authDb, {
      tokenHash,
      sessionSecretHash: secretHash,
      ipHmac: hash("ip"),
      sessionTtlSeconds: 8 * 3600,
      signupsPerIpDay: 1000,
      budgetLimitMicros: 5_000_000n,
      budgetCurrency: "USD",
    });
    if (got === null) throw new Error("no sign-in");
    for (const k of [1, 2])
      await pgx.admin.insert(cmsSites).values({
        orgId: got.orgId,
        kind: "wordpress",
        baseUrl: `https://${got.orgId.slice(0, 8)}-${String(k)}.example`,
        credentialRef: `WP_${String(k)}`,
      });
    const [o] = await admin<{ account: string; person: string }>(
      sql`select o.parent_org_id as account, s.person_id as person
            from sessions s join organizations o on o.id = s.org_id where s.id = ${got.sessionId}::uuid`,
    );
    return {
      org: got.orgId,
      account: o?.account ?? "",
      person: o?.person ?? "",
      s: sealed(got.sessionId, secret),
    };
  };
  const dbStep = async () =>
    Number(
      (
        await admin<{ s: string }>(
          sql`select floor(extract(epoch from clock_timestamp()) / 30)::bigint::text as s`,
        )
      )[0]?.s,
    );
  const codeAt = (secret: string, step: number) =>
    totpCode(base32Decode(secret) ?? new Uint8Array(), step);
  /** A code the app shows now. Its step is made unused first, so a case need not wait 30 seconds. */
  const code = async (p: Enrolled) => {
    await admin(
      sql`update person_second_steps set last_step = 0 where person_id = ${p.person}::uuid`,
    );
    return codeAt(p.secret, await dbStep());
  };
  /** Six digits that no step near now has. */
  const wrong = async (secret: string) => {
    const d = await dbStep();
    const right = new Set([-2, -1, 0, 1, 2, 3].map((k) => codeAt(secret, d + k)));
    for (;;) {
      const c = String(randomInt(1_000_000)).padStart(6, "0");
      if (!right.has(c)) return c;
    }
  };
  const secretOf = (s: Signed) => s.cookie.split("=")[1]?.split(".")[1] ?? "";
  const handedOut = (h: Headers): Signed => {
    const value = (name: string) =>
      h
        .getSetCookie()
        .find((c) => c.startsWith(`${name}=`))
        ?.split(";")[0]
        ?.slice(name.length + 1) ?? "";
    const v = value(SESSION_COOKIE);
    secrets.push(v.split(".")[1] ?? "no session cookie");
    return {
      id: v.split(".")[0] ?? "",
      cookie: `${SESSION_COOKIE}=${v}`,
      csrf: value(CSRF_COOKIE),
    };
  };
  const setup = async (s: Signed, body: unknown = {}) => {
    const r = await call(SETUP, s, body);
    expect([r.status, r.json.code]).toEqual([200, undefined]);
    const { secret } = SecondStepSetupResponse.parse(r.json);
    secrets.push(secret);
    return secret;
  };
  const confirm = async (s: Signed, secret: string) => {
    const r = await call(CONFIRM, s, { code: codeAt(secret, await dbStep()) });
    expect([r.status, r.json.code]).toEqual([200, undefined]);
    const out = SecondStepConfirmResponse.parse(r.json);
    secrets.push(...out.recovery_codes, ...out.recovery_codes.map((c) => c.replaceAll("-", "")));
    return { out, next: handedOut(r.headers) };
  };
  const enrol = async (tag: string): Promise<Enrolled> => {
    const p = await signUp(tag);
    const secret = await setup(p.s);
    const { out, next } = await confirm(p.s, secret);
    return { ...p, s: next, before: p.s, secret, recovery: out.recovery_codes };
  };
  const status = async (s: Signed) => {
    const r = await call(STATUS, s);
    expect(r.status).toBe(200);
    return SecondStepStatus.parse(r.json);
  };
  const ON = { enabled: true, recovery_codes_left: 10 };
  const OFF = { enabled: false, recovery_codes_left: 0 };
  /** The row of the person's step, to prove a refusal changed nothing. */
  const row = async (person: string) =>
    (
      await admin<Record<string, unknown>>(
        sql`select encode(secret_sealed, 'hex') as secret, encode(pending_sealed, 'hex') as pending,
                   (select string_agg(encode(code_sealed, 'hex'), ',' order by n) from person_recovery_codes c
                     where c.person_id = x.person_id and used_at is null) as codes
              from person_second_steps x where person_id = ${person}::uuid`,
      )
    )[0];
  const counted = async (bucketClass: string, person: string) =>
    (
      await admin<{ w: number; c: number }>(
        sql`select window_seconds as w, count as c from rate_limit_buckets
             where bucket = ${`${bucketClass}:${person}`} order by window_seconds`,
      )
    ).map((r) => r.c);
  const signedInAgo = (s: Signed, minutes: number) =>
    // A session row takes no update but its revocation: the owner's triggers are off for this one.
    pgx.adminPool.connect().then(async (c) => {
      try {
        await c.query("set session_replication_role = replica");
        await c.query(
          "update sessions set signed_in_at = now() - make_interval(mins => $1) where id = $2",
          [minutes, s.id],
        );
      } finally {
        await c.query("set session_replication_role = origin");
        c.release();
      }
    });

  it("turns the step on for one person: B's status, row and session are untouched", async () => {
    const [a, b] = [await signUp("on-a"), await signUp("on-b")];
    expect(await status(a.s)).toEqual(OFF);
    const secret = await setup(a.s);
    // Pending is not on.
    expect(await status(a.s)).toEqual(OFF);
    const { next } = await confirm(a.s, secret);
    expect(await status(next)).toEqual(ON);
    expect(await status(b.s)).toEqual(OFF);
    expect(await row(b.person)).toBeUndefined();
    // Sealed: neither the secret nor its bytes are in the row.
    const stored = String((await row(a.person))?.secret);
    expect(stored).not.toContain(Buffer.from(secret).toString("hex"));
    expect(stored).not.toContain(Buffer.from(base32Decode(secret) ?? []).toString("hex"));
  });

  it("a session of B cannot read, confirm, disable or replace what belongs to A", async () => {
    const [a, b] = [await enrol("x-a"), await signUp("x-b")];
    const pendingOfA = await setup(a.s, { code: await code(a) });
    const before = await row(a.person);
    expect(await status(b.s)).toEqual(OFF);
    expect(await refused(call(CONFIRM, b.s, { code: codeAt(pendingOfA, await dbStep()) }))).toEqual(
      INVALID,
    );
    expect(await refused(call(DISABLE, b.s, { code: await code(a) }))).toEqual(INVALID);
    expect(await refused(call(DISABLE, b.s, { code: a.recovery[0] }))).toEqual(INVALID);
    expect(await refused(call(CODES, b.s, { code: a.recovery[0] }))).toEqual(INVALID);
    // With a step of B's own, A's codes still open nothing.
    const bOn = { ...b, ...(await confirm(b.s, await setup(b.s))) };
    expect(await refused(call(DISABLE, bOn.next, { code: a.recovery[0] }))).toEqual(INVALID);
    // A body that names A is not a body of these routes.
    for (const [route, body] of [
      [DISABLE, { code: a.recovery[0], person_id: a.person }],
      [REQUIRE, { code: a.recovery[0], required: true, account_id: a.account }],
    ] as const)
      expect(await refused(call(route, bOn.next, body))).toEqual([400, "validation_failed"]);
    expect(await row(a.person)).toEqual(before);
    expect(await status(a.s)).toEqual(ON);
  });

  it("confirm replaces the session: new cookies, the old one dead, the expiry kept; B stays signed in", async () => {
    const [p, b] = [await signUp("rep-a"), await signUp("rep-b")];
    const [old] = await admin<{ e: string; at: string }>(
      sql`select expires_at::text as e, signed_in_at::text as at from sessions where id = ${p.s.id}::uuid`,
    );
    const { out, next } = await confirm(p.s, await setup(p.s));
    expect(next.id).not.toBe(p.s.id);
    expect(out.session.csrf_token).toBe(next.csrf);
    expect(out.session.org.id).toBe(p.org);
    expect((await call(STATUS, p.s)).status).toBe(401);
    // The old session's CSRF token does not go with the new cookie.
    expect(await refused(call(STATUS, { ...next, csrf: p.s.csrf }))).toEqual([403, "csrf_failed"]);
    const [now] = await admin<{ e: string; at: string; via: string; passed: boolean }>(
      sql`select expires_at::text as e, signed_in_at::text as at, second_step_via as via,
                 second_step_at is not null as passed from sessions where id = ${next.id}::uuid`,
    );
    expect(now).toEqual({ ...old, via: "app", passed: true });
    expect(new Date(out.session.expires_at).getTime()).toBe(new Date(old?.e ?? 0).getTime());
    expect((await call(STATUS, b.s)).status).toBe(200);
  });

  it("setup needs a sign-in of at most 10 minutes: 403 sign_in_again, nothing stored; a fresh one works", async () => {
    const [a, b] = [await signUp("old-a"), await signUp("old-b")];
    await signedInAgo(a.s, 11);
    await signedInAgo(b.s, 9);
    expect(await refused(call(SETUP, a.s, {}))).toEqual([403, "sign_in_again"]);
    expect(await row(a.person)).toBeUndefined();
    await setup(b.s);
    expect((await row(b.person))?.pending).toBeTruthy();
  });

  it("with the step on, setup needs a code and never touches the active secret", async () => {
    const [a, b] = [await enrol("re-a"), await enrol("re-b")];
    const before = await row(a.person);
    expect(await refused(call(SETUP, a.s, {}))).toEqual(INVALID);
    expect(await refused(call(SETUP, a.s, { code: await code(b) }))).toEqual(INVALID);
    expect(await row(a.person)).toEqual(before);
    const secret = await setup(a.s, { code: await code(a) });
    expect((await row(a.person))?.secret).toBe(before?.secret);
    // The replacement: the old app's code and the old recovery codes are void.
    const { next } = await confirm(a.s, secret);
    expect(await refused(call(DISABLE, next, { code: await code(a) }))).toEqual(INVALID);
    expect(await refused(call(DISABLE, next, { code: a.recovery[1] }))).toEqual(INVALID);
    expect(await status(next)).toEqual(ON);
    expect(await status(b.s)).toEqual(ON);
  });

  it("counts every try: the sixth in 15 minutes is 429 with Retry-After even when right; B is not counted", async () => {
    const [a, b] = [await enrol("six-a"), await enrol("six-b")];
    // Right or wrong, of any shape and on any of the routes: one count for the person.
    expect(await refused(call(DISABLE, a.s, { code: await wrong(a.secret) }))).toEqual(INVALID);
    expect(await refused(call(CODES, a.s, { code: await wrong(a.secret) }))).toEqual(INVALID);
    expect(await refused(call(SETUP, a.s, { code: "not a code" }))).toEqual(INVALID);
    expect(
      await refused(call(REQUIRE, a.s, { code: await wrong(a.secret), required: true })),
    ).toEqual(INVALID);
    expect(await refused(call(DISABLE, a.s, { code: "AAAA-AAAA-AAAA" }))).toEqual(INVALID);
    expect(await counted("second_step_session", a.person)).toEqual([5, 5]);
    const sixth = await call(DISABLE, a.s, { code: await code(a) });
    expect([sixth.status, sixth.json.code]).toEqual([429, "rate_limited"]);
    const wait = Number(sixth.headers.get("Retry-After"));
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(900);
    expect(await status(a.s)).toEqual(ON);
    expect((await call(DISABLE, b.s, { code: await code(b) })).status).toBe(200);
  });

  it("20 parallel wrong tries: five are compared, the rest are 429", async () => {
    const [a, b] = [await enrol("par-a"), await enrol("par-b")];
    const bad = await wrong(a.secret);
    const all = await Promise.all(
      Array.from({ length: 20 }, () => call(DISABLE, a.s, { code: bad })),
    );
    expect(all.filter((r) => r.status === 400)).toHaveLength(5);
    expect(all.filter((r) => r.status === 429)).toHaveLength(15);
    expect(await counted("second_step_session", b.person)).toEqual([]);
  });

  it("the 21st try of a day is 400 even when right", async () => {
    const [a, b] = [await enrol("day-a"), await enrol("day-b")];
    await call(DISABLE, a.s, { code: await wrong(a.secret) });
    await admin(
      sql`update rate_limit_buckets set count = 20
           where bucket = ${`second_step_session:${a.person}`} and window_seconds = 86400`,
    );
    expect(await refused(call(DISABLE, a.s, { code: await code(a) }))).toEqual(INVALID);
    expect(await status(a.s)).toEqual(ON);
    expect((await call(DISABLE, b.s, { code: await code(b) })).status).toBe(200);
  });

  it("a recovery code never counts in the sign-in's app bucket, and a pending code in its own", async () => {
    const [a, b] = [await enrol("bkt-a"), await enrol("bkt-b")];
    expect(await refused(call(CODES, a.s, { code: "AAAA-AAAA-AAAA" }))).toEqual(INVALID);
    expect((await call(CODES, a.s, { code: a.recovery[2] })).status).toBe(200);
    expect(await counted("second_step", a.person)).toEqual([]);
    expect(await counted("second_step_session", a.person)).toEqual([2, 2]);
    expect(await counted("second_step_confirm", a.person)).toEqual([1, 1]);
    // With the session's tries spent, the code of a pending secret can still be confirmed.
    const pending = await setup(b.s, { code: await code(b) });
    for (let i = 0; i < 5; i++) await call(DISABLE, b.s, { code: await wrong(b.secret) });
    expect((await call(DISABLE, b.s, { code: await code(b) })).status).toBe(429);
    await confirm(b.s, pending);
  });

  it("confirm: five wrong codes, then 429; a recovery code or a stale pending secret confirms nothing", async () => {
    const [a, b] = [await enrol("cf-a"), await signUp("cf-b")];
    const secret = await setup(a.s, { code: await code(a) });
    expect(await refused(call(CONFIRM, a.s, { code: a.recovery[0] }))).toEqual(INVALID);
    // The active app's code is not the pending one's.
    expect(await refused(call(CONFIRM, a.s, { code: await code(a) }))).toEqual(INVALID);
    // One was the enrolment, two are above: three more reach the sixth.
    for (let i = 0; i < 2; i++)
      expect(await refused(call(CONFIRM, a.s, { code: await wrong(secret) }))).toEqual(INVALID);
    const sixth = await call(CONFIRM, a.s, { code: codeAt(secret, await dbStep()) });
    expect(sixth.status).toBe(429);
    expect(sixth.headers.get("Retry-After")).toMatch(/^[1-9][0-9]*$/);
    const stale = await setup(b.s);
    await admin(
      sql`update person_second_steps set pending_at = now() - interval '16 minutes' where person_id = ${b.person}::uuid`,
    );
    expect(await refused(call(CONFIRM, b.s, { code: codeAt(stale, await dbStep()) }))).toEqual(
      INVALID,
    );
    expect(await status(b.s)).toEqual(OFF);
  });

  it("a used time step is refused again, and codes are read as typed", async () => {
    const [a, b] = [await enrol("use-a"), await enrol("use-b")];
    const c = await code(a);
    expect((await call(CODES, a.s, { code: `${c.slice(0, 3)} ${c.slice(3)}` })).status).toBe(200);
    expect(await refused(call(DISABLE, a.s, { code: c }))).toEqual(INVALID);
    const typed = (b.recovery[0] ?? "").toLowerCase().replaceAll("-", " ");
    const typedZero = typed.replaceAll("o", "0").replaceAll("i", "1").replaceAll("b", "8");
    const r = await call(CODES, b.s, { code: typedZero });
    expect(r.status).toBe(200);
    const fresh = SecondStepRecoveryCodesResponse.parse(r.json).recovery_codes;
    secrets.push(...fresh);
    // Every older code is void; a new one works once and the step stays on.
    expect(await refused(call(CODES, b.s, { code: b.recovery[1] }))).toEqual(INVALID);
    expect((await call(DISABLE, b.s, { code: fresh[0] })).status).toBe(200);
    expect(await status(b.s)).toEqual(OFF);
  });

  it("disable removes the row and the codes and ends the person's other sessions, not B's", async () => {
    const [a, b] = [await enrol("dis-a"), await enrol("dis-b")];
    const other = newSessionSecret();
    const [copy] = await admin<{ id: string }>(
      sql`insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at, signed_in_at)
          select gen_random_uuid(), org_id, user_id, person_id, ${other.secretHash}, ip_hmac, now(), expires_at, now()
            from sessions where id = ${a.s.id}::uuid returning id`,
    );
    const second = sealed(copy?.id ?? "", other.secret);
    expect(await status(second)).toEqual(ON);
    const r = await call(DISABLE, a.s, { code: await code(a) });
    expect(r.json).toEqual(OFF);
    expect(await status(a.s)).toEqual(OFF);
    expect(await row(a.person)).toBeUndefined();
    expect((await call(STATUS, second)).status).toBe(401);
    expect(await status(b.s)).toEqual(ON);
  });

  it("the requirement: only the holder, only with a code; it binds the account's people and not B's", async () => {
    const [a, b] = [await enrol("req-a"), await enrol("req-b")];
    const hold = (p: Person, by: string | null) =>
      admin(
        sql`update organizations set holder_person_id = ${by}::uuid where id = ${p.account}::uuid`,
      );
    const required = async (p: Person) =>
      (
        await admin<{ r: boolean }>(
          sql`select require_two_step as r from organizations where id = ${p.account}::uuid`,
        )
      )[0]?.r;
    await hold(a, b.person);
    await hold(b, b.person);
    // A right code of a person who does not hold the account of their session; B holds A's account
    // here, and B's session still names only B's.
    const NOT_HOLDER = [403, "not_account_holder"];
    expect(await refused(call(REQUIRE, a.s, { code: await code(a), required: true }))).toEqual(
      NOT_HOLDER,
    );
    expect((await call(REQUIRE, b.s, { code: await code(b), required: true })).status).toBe(200);
    expect([await required(a), await required(b)]).toEqual([false, true]);
    expect(await refused(call(REQUIRE, b.s, { required: false }))).toEqual([
      400,
      "validation_failed",
    ]);
    expect(
      await refused(call(REQUIRE, b.s, { code: await wrong(b.secret), required: false })),
    ).toEqual(INVALID);
    expect(await required(b)).toBe(true);
    // Required: B may not turn the step off, A may. A wrong code is still a wrong code, and the
    // refusal spends no recovery code.
    const REQUIRED = [403, "two_step_required"];
    expect(await refused(call(DISABLE, b.s, { code: await wrong(b.secret) }))).toEqual(INVALID);
    expect(await refused(call(DISABLE, b.s, { code: b.recovery[0] }))).toEqual(REQUIRED);
    expect(await status(b.s)).toEqual(ON);
    expect((await call(DISABLE, a.s, { code: await code(a) })).status).toBe(200);
    const lifted = await call(REQUIRE, b.s, { code: await code(b), required: false });
    expect(lifted.json).toEqual({ required: false });
    expect(await required(b)).toBe(false);
  });

  it("a session that ends while its code is compared is 401 for disable and the requirement, and changes nothing", async () => {
    const [a, b] = [await enrol("end-a"), await enrol("end-b")];
    const end = (id: string) =>
      admin(sql`update sessions set revoked_at = clock_timestamp() where id = ${id}::uuid`);
    const ending = makeApp({
      store: {
        ...store,
        disable: async (s, claim) => (await end(s.sessionId), store.disable(s, claim)),
        setRequired: async (s, on, claim) => (
          await end(s.sessionId),
          store.setRequired(s, on, claim)
        ),
      },
    });
    const before = [await row(a.person), await row(b.person)];
    expect(await refused(call(DISABLE, a.s, { code: await code(a) }, ending))).toEqual([
      401,
      "unauthorized",
    ]);
    expect(
      await refused(call(REQUIRE, b.s, { code: await code(b), required: true }, ending)),
    ).toEqual([401, "unauthorized"]);
    expect([await row(a.person), await row(b.person)]).toEqual(before);
    expect(
      await admin(
        sql`select 1 from organizations where id in (${a.account}::uuid, ${b.account}::uuid) and require_two_step`,
      ),
    ).toEqual([]);
  });

  it("Retry-After is the end the database gives, not a length this process knows", async () => {
    const [a, b] = [await enrol("ra-a"), await enrol("ra-b")];
    const fn = "two_step_code_try(uuid, text, text)";
    const [held] = await admin<{ def: string }>(
      sql`select pg_get_functiondef(${fn}::regprocedure) as def`,
    );
    const def = held?.def ?? "";
    // The same function with a window of 1800 seconds in what it answers.
    const longer = def.replace("* 900 + 900", "* 900 + 1800");
    expect(longer).not.toBe(def);
    for (let i = 0; i < 5; i++) await call(DISABLE, a.s, { code: await wrong(a.secret) });
    const left = async () =>
      Number(
        (
          await admin<{ s: string }>(
            sql`select (900 - extract(epoch from clock_timestamp()) % 900)::text as s`,
          )
        )[0]?.s,
      );
    const waits = async () => {
      const r = await call(DISABLE, a.s, { code: await code(a) });
      expect([r.status, r.json.code]).toEqual([429, "rate_limited"]);
      expect(r.headers.get("RateLimit-Reset")).toBe(r.headers.get("Retry-After"));
      return Number(r.headers.get("Retry-After")) - (await left());
    };
    // Never before the window ends, and at most the time of the call after it.
    const now = await waits();
    expect(now).toBeGreaterThanOrEqual(0);
    expect(now).toBeLessThan(10);
    await admin(sql.raw(longer));
    try {
      const later = await waits();
      expect(later).toBeGreaterThanOrEqual(900);
      expect(later).toBeLessThan(910);
    } finally {
      await admin(sql.raw(def));
    }
    expect((await call(DISABLE, b.s, { code: await code(b) })).status).toBe(200);
  });

  it("a client switch without the step into an account that requires it: 403 sign_in_again, the session kept; B switches", async () => {
    const [a, b] = [await signUp("sw-a"), await signUp("sw-b")];
    const second = async (p: Person) => {
      const got = await addClientOrg(authDb, {
        sessionId: p.s.id,
        secretHash: hash(secretOf(p.s)),
        name: "Second",
        maxClients: 3,
        budgetCurrency: "USD",
        budgetLimitMicros: 5_000_000n,
        idempotencyKey: `add-${p.org}`,
        fingerprint: hash(p.org),
      });
      if (got.kind !== "added") throw new Error(`no second client: ${got.kind}`);
      return got.orgId;
    };
    const [a2, b2] = [await second(a), await second(b)];
    await admin(
      sql`update organizations set require_two_step = true where id = ${a.account}::uuid`,
    );
    const withClients = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      rateLimit: { ipHashKey: "k".repeat(32), socketAddress: () => "203.0.113.7" },
      auth: {
        authDb,
        limitDb: pgx.app,
        humanCheck: fakeHumanCheck(),
        emailSender: new FakeEmailSender(),
        ipHashKey: "k".repeat(32),
        appOrigin: "https://app.example.com",
        verify: { signupsPerIpDay: 1000, freeBudgetMicros: 5_000_000n },
      },
      clients: dbClientsStore(pgx.app, authDb),
    });
    const sessions = () =>
      admin(sql`select id, revoked_at from sessions where person_id = ${a.person}::uuid`);
    const before = await sessions();
    const r = await call(SWITCH, a.s, { client_id: a2 }, withClients);
    expect([r.status, r.json.code]).toEqual([403, "sign_in_again"]);
    expect(r.headers.getSetCookie()).toEqual([]);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(await sessions()).toEqual(before);
    expect((await call(STATUS, a.s)).status).toBe(200);
    // The rule is told only for a client of the session's own account.
    expect(await refused(call(SWITCH, a.s, { client_id: b2 }, withClients))).toEqual([
      404,
      "not_found",
    ]);
    const moved = await call(SWITCH, b.s, { client_id: b2 }, withClients);
    expect(moved.status).toBe(200);
    handedOut(moved.headers);
  });

  it("every route needs the session and its CSRF token, and takes no ticket beside a session", async () => {
    const [a, b] = [await enrol("csrf-a"), await enrol("csrf-b")];
    const all: [Route, unknown][] = [
      [STATUS, undefined],
      [SETUP, {}],
      [CONFIRM, { code: "123456" }],
      [DISABLE, { code: "123456" }],
      [CODES, { code: "123456" }],
      [REQUIRE, { code: "123456", required: true }],
    ];
    for (const [route, body] of all) {
      expect(await refused(call(route, { ...a.s, csrf: b.s.csrf }, body))).toEqual([
        403,
        "csrf_failed",
      ]);
      expect((await app.request(route[1], { method: route[0] })).status).toBe(401);
    }
    const ticket = randomBytes(32).toString("base64url");
    // A fresh sign-in with the step off, which `{}` would set up.
    const fresh = await signUp("csrf-c");
    expect(await refused(call(SETUP, fresh.s, { ticket }))).toEqual(INVALID);
    expect(await row(fresh.person)).toBeUndefined();
    expect(await refused(call(CONFIRM, a.s, { ticket, code: "123456" }))).toEqual(INVALID);
    expect(await counted("second_step_session", a.person)).toEqual([]);
    expect(await counted("second_step_confirm", a.person)).toEqual([1, 1]);
  });

  it("no key, or a row that does not open (B's row copied to A): 503 for that person only", async () => {
    const [a, b] = [await enrol("key-a"), await enrol("key-b")];
    const noKey = makeApp({ key: null });
    expect(await refused(call(DISABLE, a.s, { code: await code(a) }, noKey))).toEqual([
      503,
      "service_unavailable",
    ]);
    expect((await call(STATUS, a.s, undefined, noKey)).status).toBe(200);
    await admin(
      sql`update person_second_steps x set secret_sealed = y.secret_sealed from person_second_steps y
           where x.person_id = ${a.person}::uuid and y.person_id = ${b.person}::uuid`,
    );
    await admin(
      sql`update person_recovery_codes x set code_sealed = y.code_sealed from person_recovery_codes y
           where x.person_id = ${a.person}::uuid and y.person_id = ${b.person}::uuid and x.n = y.n`,
    );
    // B's codes, typed in A's session: not a match, because the copied row does not open for A.
    for (const typed of [await code(b), b.recovery[0]])
      expect(await refused(call(DISABLE, a.s, { code: typed }))).toEqual([
        503,
        "service_unavailable",
      ]);
    expect(await status(a.s)).toEqual(ON);
    expect((await call(DISABLE, b.s, { code: await code(b) })).status).toBe(200);
  });

  it("a database error answers 503 and logs its SQLSTATE only, never the values it carries", async () => {
    const [a, b] = [await enrol("log-a"), await enrol("log-b")];
    // The count cannot be written: the code is not looked at.
    await admin(
      sql`revoke execute on function two_step_code_try(uuid, text, text) from levyrail_auth`,
    );
    try {
      expect(await refused(call(DISABLE, a.s, { code: await code(a) }))).toEqual([
        503,
        "service_unavailable",
      ]);
    } finally {
      await admin(
        sql`grant execute on function two_step_code_try(uuid, text, text) to levyrail_auth`,
      );
    }
    // An error that carries everything the call had.
    const failing = makeApp({
      store: {
        ...store,
        newRecoveryCodes: (s, claim, codes) =>
          Promise.reject(new Error(`failed ${s.secretHash} ${JSON.stringify([claim, codes])}`)),
      },
    });
    const typed = await code(b);
    const [held] = await admin<{ h: string }>(
      sql`select secret_hash as h from sessions where id = ${b.s.id}::uuid`,
    );
    secrets.push(held?.h ?? "no session");
    expect((await call(CODES, b.s, { code: typed }, failing)).status).toBe(503);
    expect(logs).toEqual([
      "second step disable: failed (42501)",
      "second step recovery codes: failed (no code)",
    ]);
    expect(await status(a.s)).toEqual(ON);
  });
});
