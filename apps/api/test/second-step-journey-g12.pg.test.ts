// REAL POSTGRES, ADR-041 (proposed): the two-step sign-in as one person's journey, and the ticket as
// one browser's and used once. The cases carry the names of the end-to-end todo list and run in
// process against the routes; every case has two accounts A and B, each from a real first sign-in,
// each client with two sites. The rig below is the one of the ticket cases, copied unchanged.
import { createHash, randomBytes, randomInt } from "node:crypto";
import {
  SecondStepConfirmResponse,
  SecondStepSetupResponse,
  SecondStepTicketResponse,
  VerifyResponse,
} from "@levyrail/contracts/api";
import { type Db, cmsSites, createMagicLink } from "@levyrail/db";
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
import { signInCodeHmac } from "../src/auth/sign-in-code.js";
import { dbSecondStepStore } from "../src/auth/second-step/store.js";
import { dbTicketStore } from "../src/auth/second-step/ticket-store.js";
import { base32Decode, totpCode } from "../src/auth/totp.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const KEY = { id: "k1", key: Buffer.alloc(32, 9) };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const SESSION = "__Host-levyrail_session";
const CSRF = "__Host-levyrail_csrf";
const STEP = "__Host-levyrail_second_step";
const OAUTH = "__Host-levyrail_oauth";
const LINK = "/v1/auth/magic-link/verify";
const CODE = "/v1/auth/sign-in-code/verify";
const VERIFY = "/v1/auth/second-step/verify";
const SETUP = "/v1/auth/second-step/setup";
const CONFIRM = "/v1/auth/second-step/confirm";
const INVALID = [400, "invalid_second_step"];

interface Person {
  email: string;
  org: string;
  account: string;
  person: string;
  cookie: string;
  csrf: string;
}
interface Enrolled extends Person {
  secret: string;
  recovery: string[];
}
interface Ticket {
  ticket: string;
  cookie: string;
}
type App = ReturnType<typeof createApp>;

function rig() {
  let pgx: FreshPostgres;
  let authPool: pg.Pool;
  let authDb: Db;
  let app: App;
  let n = 0;
  let secrets: string[] = [];
  let logs: string[] = [];
  let refusals: string[] = [];

  /** An error as a careless logger would print it: every own field, and its causes. */
  const text = (e: unknown): string =>
    e instanceof Error
      ? `${e.message} ${JSON.stringify(Object.entries(e))} ${text(e.cause)}`
      : JSON.stringify(e);
  const makeApp = (o: { key?: null; tickets?: false } = {}) => {
    const logger = {
      error: (m: string, e?: unknown) => void logs.push(e === undefined ? m : `${m} ${text(e)}`),
      info: (m: string) => void logs.push(m),
    };
    return createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      logger,
      auth: {
        authDb,
        limitDb: pgx.app,
        humanCheck: fakeHumanCheck(),
        emailSender: new FakeEmailSender(),
        ipHashKey: "k".repeat(32),
        appOrigin: "https://app.example.com",
        logger,
        socketAddress: () => "203.0.113.7",
        verify: {
          signupsPerIpDay: 1000,
          freeBudgetMicros: 5_000_000n,
          signInCode: true,
          verifyIpPerHour: 100_000,
        },
      },
      secondStep: {
        store: dbSecondStepStore(authDb),
        ...(o.tickets === false ? {} : { tickets: dbTicketStore(authDb) }),
        key: o.key === null ? null : KEY,
        issuer: "Levyrail (staging)",
      },
    });
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 10 });
    authPool.on("error", () => undefined);
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    authDb = drizzle(authPool, { schema });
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
    if (left < 20) await new Promise((r) => setTimeout(r, (left + 1) * 1000));
  });
  afterEach(() => {
    const said = [...logs, ...refusals].join("\n");
    for (const s of secrets.filter((x) => x.length >= 6))
      expect(said.includes(s), "a secret in a log, a refusal or a header").toBe(false);
  });

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  const setCookie = (h: Headers, name: string) =>
    h.getSetCookie().find((c) => c.startsWith(`${name}=`));
  const cookieOf = (h: Headers, name: string) =>
    setCookie(h, name)
      ?.split(";")[0]
      ?.slice(name.length + 1);

  const post = async (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
    on = app,
  ) => {
    const sent = body as { code?: unknown; ticket?: unknown; token?: unknown };
    for (const v of [sent.code, sent.ticket, sent.token])
      if (typeof v === "string") secrets.push(v);
    const r = await on.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const raw = await r.text();
    if (r.status !== 200) refusals.push(raw);
    for (const [k, v] of r.headers) if (k !== "set-cookie") refusals.push(`${k}: ${v}`);
    return {
      status: r.status,
      headers: r.headers,
      raw,
      json: (raw.startsWith("{") ? JSON.parse(raw) : {}) as { code?: string },
    };
  };
  const refused = async (p: ReturnType<typeof post>) => {
    const r = await p;
    expect(cookieOf(r.headers, SESSION) ?? "", "a session cookie on a refusal").toBe("");
    return [r.status, r.json.code];
  };

  /** A live link of the address, with a six-digit code or a provider's identity. */
  const link = async (email: string, o: { code?: string; google?: string } = {}) => {
    const [t, binding] = [token(), token()];
    // The hourly cap of links per address is not what is tested here.
    await admin(sql`delete from magic_link_tokens where email = ${email}`);
    const stored = await createMagicLink(authDb, {
      email,
      tokenHash: hash(t),
      ipHmac: hash("ip"),
      ttlSeconds: 900,
      maxLive: 3,
      ...(o.code === undefined ? {} : { codeHmac: signInCodeHmac(SECRET, email, o.code) }),
    });
    expect(stored).toBe(true);
    if (o.google !== undefined)
      // As `oauth_complete_login` stores it: a 60-second token bound to the browser of the callback.
      await admin(
        sql`update magic_link_tokens set identity_provider = 'google', identity_subject = ${o.google},
                   binding_hash = ${hash(binding)}, expires_at = created_at + interval '60 seconds'
             where token_hash = ${hash(t)}`,
      );
    return { token: t, cookie: `${OAUTH}=${binding}` };
  };
  const address = async (email: string) => ({
    ...(
      await admin<{ org: string; account: string; person: string }>(
        sql`select u.org_id as org, o.parent_org_id as account, p.id as person
              from people p join users u on u.person_id = p.id join organizations o on o.id = u.org_id
             where p.email = ${email}`,
      )
    )[0],
  });

  /** A real first sign-in: a new account, its first client and two sites. */
  const signUp = async (tag: string): Promise<Person> => {
    const email = `${tag}-${String(++n)}@example.com`;
    const r = await post(LINK, { token: (await link(email)).token });
    expect([r.status, r.json.code]).toEqual([200, undefined]);
    const { csrf_token } = VerifyResponse.parse(r.json);
    const who = await address(email);
    const org = who.org ?? "";
    for (const k of [1, 2])
      await pgx.admin.insert(cmsSites).values({
        orgId: org,
        kind: "wordpress",
        baseUrl: `https://${org.slice(0, 8)}-${String(k)}.example`,
        credentialRef: `WP_${String(k)}`,
      });
    return {
      email,
      org,
      account: who.account ?? "",
      person: who.person ?? "",
      cookie: `${SESSION}=${cookieOf(r.headers, SESSION) ?? ""}`,
      csrf: csrf_token,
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
  /**
   * Every person's time steps made unused: a case need not wait 30 seconds, and a refusal below is the
   * comparison's, not that of a step the enrolment had already spent.
   */
  const freeSteps = () => admin(sql`update person_second_steps set last_step = 0`);
  /** A code the app shows now, of an unused step. */
  const code = async (p: Enrolled) => {
    await freeSteps();
    return codeAt(p.secret, await dbStep());
  };
  /** Six digits that no step near now has. */
  const wrong = async (secret: string) => {
    await freeSteps();
    const d = await dbStep();
    const right = new Set([-2, -1, 0, 1, 2, 3].map((k) => codeAt(secret, d + k)));
    for (;;) {
      const c = String(randomInt(1_000_000)).padStart(6, "0");
      if (!right.has(c)) return c;
    }
  };
  /** An authenticator app turned on in the session of a first sign-in. */
  const enrol = async (tag: string): Promise<Enrolled> => {
    const p = await signUp(tag);
    const h = { Cookie: p.cookie, "X-CSRF-Token": p.csrf };
    const { secret } = SecondStepSetupResponse.parse((await post(SETUP, {}, h)).json);
    const r = await post(CONFIRM, { code: codeAt(secret, await dbStep()) }, h);
    const { recovery_codes } = SecondStepConfirmResponse.parse(r.json);
    secrets.push(secret, ...recovery_codes, ...recovery_codes.map((c) => c.replaceAll("-", "")));
    return { ...p, secret, recovery: recovery_codes };
  };
  const held = (r: Awaited<ReturnType<typeof post>>, kind: "required" | "setup"): Ticket => {
    expect([r.status, r.json.code]).toEqual([200, undefined]);
    const body = SecondStepTicketResponse.parse(r.json);
    expect(body.second_step).toBe(kind);
    expect([setCookie(r.headers, SESSION), setCookie(r.headers, CSRF)]).toEqual([
      undefined,
      undefined,
    ]);
    const browser = cookieOf(r.headers, STEP) ?? "";
    secrets.push(body.ticket, browser);
    return { ticket: body.ticket, cookie: `${STEP}=${browser}` };
  };
  /** A first step by link of a person held for the second. */
  const first = async (p: Person, kind: "required" | "setup" = "required") =>
    held(await post(LINK, { token: (await link(p.email)).token }), kind);
  const verify = (t: Ticket, typed: string, on = app) =>
    post(VERIFY, { ticket: t.ticket, code: typed }, { Cookie: t.cookie }, on);

  const live = async (person: string) =>
    (
      await admin<{ c: number }>(
        sql`select count(*)::int as c from sessions where person_id = ${person}::uuid and revoked_at is null`,
      )
    )[0]?.c;
  const counted = async (bucketClass: string, person: string) =>
    (
      await admin<{ c: number }>(
        sql`select count as c from rate_limit_buckets
             where bucket = ${`${bucketClass}:${person}`} order by window_seconds`,
      )
    ).map((r) => r.c);
  const identities = async (person: string) =>
    (
      await admin<{ s: string }>(
        sql`select subject as s from user_identities where person_id = ${person}::uuid`,
      )
    ).map((r) => r.s);
  const require2 = (p: Person) =>
    admin(sql`update organizations set require_two_step = true where id = ${p.account}::uuid`);

  return {
    admin,
    app: () => app,
    code,
    codeAt,
    cookieOf,
    counted,
    dbStep,
    enrol,
    first,
    held,
    identities,
    link,
    live,
    logs: () => logs,
    makeApp,
    post,
    refused,
    require2,
    secrets: () => secrets,
    setCookie,
    signUp,
    verify,
    wrong,
  };
}

const STATUS = "/v1/auth/second-step";

describePg("two-step sign-in: the journey of one person", () => {
  const x = rig();
  const get = async (path: string, cookie: string, csrf = "") => {
    const r = await x.app().request(path, {
      headers: { Cookie: cookie, ...(csrf === "" ? {} : { "X-CSRF-Token": csrf }) },
    });
    return { status: r.status, raw: await r.text() };
  };
  const status = async (p: { cookie: string; csrf: string }) => {
    const r = await get(STATUS, p.cookie, p.csrf);
    expect(r.status).toBe(200);
    return { raw: r.raw, body: JSON.parse(r.raw) as Record<string, unknown> };
  };
  const session = (r: { headers: Headers }) => `${SESSION}=${x.cookieOf(r.headers, SESSION) ?? ""}`;
  /** The session a response of a sign-in, or of confirm (which replaces the session), names. */
  const signed = (r: { headers: Headers }) => ({
    cookie: session(r),
    csrf: x.cookieOf(r.headers, CSRF) ?? "",
  });
  /** An enrolled person signed in again by both steps. */
  const both = async (p: Enrolled) => {
    const r = await x.verify(await x.first(p), await x.code(p));
    expect(r.status).toBe(200);
    return signed(r);
  };

  it("a person signs up and signs in by the link as today: no second step is asked", async () => {
    const [a, b] = [await x.signUp("j1-a"), await x.signUp("j1-b")];
    for (const p of [a, b]) {
      const r = await x.post(LINK, { token: (await x.link(p.email)).token });
      expect([r.status, r.json.code]).toEqual([200, undefined]);
      expect(r.raw).not.toContain("ticket");
      expect(VerifyResponse.parse(r.json).org.id).toBe(p.org);
      expect(x.cookieOf(r.headers, SESSION) ?? "").not.toBe("");
      expect(x.setCookie(r.headers, STEP)).toBeUndefined();
      expect((await status(p)).body).toEqual({ enabled: false, recovery_codes_left: 0 });
    }
  });

  it("setup answers the secret and its otpauth address once, and the active state stays off", async () => {
    const [a, b] = [await x.signUp("j2-a"), await x.signUp("j2-b")];
    const r = await x.post(SETUP, {}, { Cookie: a.cookie, "X-CSRF-Token": a.csrf });
    expect(r.status).toBe(200);
    const { secret, otpauth_url } = SecondStepSetupResponse.parse(r.json);
    x.secrets().push(secret);
    expect(otpauth_url).toContain(secret);
    for (const p of [a, b]) {
      const s = await status(p);
      expect(s.body.enabled).toBe(false);
      expect(s.raw).not.toContain(secret);
    }
    // Still off at the first step: A signs in by the link with no ticket.
    const again = await x.post(LINK, { token: (await x.link(a.email)).token });
    expect(x.cookieOf(again.headers, SESSION) ?? "").not.toBe("");
  });

  it("a wrong app code does not turn it on; the right one does and answers ten recovery codes once", async () => {
    const [a, b] = [await x.signUp("j3-a"), await x.signUp("j3-b")];
    const h = { Cookie: a.cookie, "X-CSRF-Token": a.csrf };
    const { secret } = SecondStepSetupResponse.parse((await x.post(SETUP, {}, h)).json);
    x.secrets().push(secret);
    expect(await x.refused(x.post(CONFIRM, { code: await x.wrong(secret) }, h))).toEqual(INVALID);
    expect((await status(a)).body.enabled).toBe(false);
    const r = await x.post(CONFIRM, { code: x.codeAt(secret, await x.dbStep()) }, h);
    expect(r.status).toBe(200);
    const { recovery_codes } = SecondStepConfirmResponse.parse(r.json);
    x.secrets().push(...recovery_codes);
    expect(new Set(recovery_codes).size).toBe(10);
    const next = signed(r);
    expect((await status(next)).body).toEqual({ enabled: true, recovery_codes_left: 10 });
    expect((await status(b)).body).toEqual({ enabled: false, recovery_codes_left: 0 });
    // Once: a second confirm of the same code, in the session confirm answered, shows no codes.
    const twice = await x.post(
      CONFIRM,
      { code: x.codeAt(secret, await x.dbStep()) },
      { Cookie: next.cookie, "X-CSRF-Token": next.csrf },
    );
    expect(twice.status).not.toBe(200);
    expect(twice.raw).not.toContain("recovery_codes");
  });

  it("the recovery codes are not shown again: the list answers only how many are left", async () => {
    const [a, b] = [await x.enrol("j4-a"), await x.enrol("j4-b")];
    for (const p of [a, b]) {
      const s = await status(await both(p));
      expect(s.body).toEqual({ enabled: true, recovery_codes_left: 10 });
      for (const c of [...a.recovery, ...b.recovery, a.secret, b.secret])
        expect(s.raw).not.toContain(c);
    }
  });

  it("turning it on ends the person's other sessions and keeps the one that confirmed", async () => {
    const [a, b] = [await x.signUp("j5-a"), await x.signUp("j5-b")];
    const other = session(await x.post(LINK, { token: (await x.link(a.email)).token }));
    expect((await get("/v1/session", other)).status).toBe(200);
    const h = { Cookie: a.cookie, "X-CSRF-Token": a.csrf };
    const { secret } = SecondStepSetupResponse.parse((await x.post(SETUP, {}, h)).json);
    x.secrets().push(secret);
    const r = await x.post(CONFIRM, { code: x.codeAt(secret, await x.dbStep()) }, h);
    expect(r.status).toBe(200);
    x.secrets().push(...SecondStepConfirmResponse.parse(r.json).recovery_codes);
    expect((await get("/v1/session", other)).status).toBe(401);
    // The browser that confirmed stays signed in: confirm answers the cookie of the session it keeps.
    expect((await get("/v1/session", session(r))).status).toBe(200);
    expect(await x.live(a.person)).toBe(1);
    // B's session is not A's to end.
    expect((await get("/v1/session", b.cookie)).status).toBe(200);
  });

  it("the next sign-in by the link answers `second_step: required` in its body, sets no session cookie", async () => {
    const [a, b] = [await x.enrol("j6-a"), await x.signUp("j6-b")];
    const before = await x.live(a.person);
    const r = await x.post(LINK, { token: (await x.link(a.email)).token });
    x.held(r, "required");
    expect(x.setCookie(r.headers, SESSION)).toBeUndefined();
    expect(await x.live(a.person)).toBe(before);
    const rb = await x.post(LINK, { token: (await x.link(b.email)).token });
    expect(x.cookieOf(rb.headers, SESSION) ?? "").not.toBe("");
  });

  it("the ticket is in no URL, redirect or Location header, and the second-step cookie is __Host-, HttpOnly, Secure, SameSite=Strict", async () => {
    const [a, b] = [await x.enrol("j7-a"), await x.enrol("j7-b")];
    for (const p of [a, b]) {
      const r = await x.post(LINK, { token: (await x.link(p.email)).token });
      const t = x.held(r, "required");
      expect(r.status).toBe(200);
      expect(r.headers.get("Location")).toBeNull();
      for (const [k, v] of r.headers) expect(`${k}: ${v}`).not.toContain(t.ticket);
      expect(x.setCookie(r.headers, STEP)).toMatch(
        /^__Host-levyrail_second_step=[A-Za-z0-9_-]+; Path=\/; Secure; SameSite=Strict; HttpOnly; Max-Age=\d+$/,
      );
    }
  });

  it.todo(
    "a right code with the ticket and its cookie makes the session; the session shows `second_step: true`",
  ); // GET /v1/session does not send `second_step` yet (the contract marks the field planned)

  it("the same journey by the six-digit sign-in code ends the same way", async () => {
    const [a, b] = [await x.enrol("j9-a"), await x.signUp("j9-b")];
    const six = "246810";
    await x.link(a.email, { code: six });
    const t = x.held(await x.post(CODE, { email: a.email, code: six }), "required");
    const r = await x.verify(t, await x.code(a));
    expect([r.status, r.json.code]).toEqual([200, undefined]);
    expect(VerifyResponse.parse(r.json).user.email).toBe(a.email);
    expect((await get("/v1/session", session(r))).status).toBe(200);
    await x.link(b.email, { code: six });
    const rb = await x.post(CODE, { email: b.email, code: six });
    expect(VerifyResponse.parse(rb.json).org.id).toBe(b.org);
  });

  it.todo(
    "the account's mail outbox holds one message per change (on, replaced, recovery code used) and none holds a code or a secret",
  ); // the second-step routes send no mail on a change yet
});

describePg("two-step sign-in: the ticket is one browser's and used once", () => {
  const x = rig();

  it("the same ticket with another browser's cookie, or with no cookie, answers invalid_second_step", async () => {
    const [a, b] = [await x.enrol("t1-a"), await x.enrol("t1-b")];
    const [ta, tb] = [await x.first(a), await x.first(b)];
    const before = [await x.live(a.person), await x.live(b.person)];
    expect(
      await x.refused(x.verify({ ticket: ta.ticket, cookie: tb.cookie }, await x.code(a))),
    ).toEqual(INVALID);
    expect(await x.refused(x.post(VERIFY, { ticket: ta.ticket, code: await x.code(a) }))).toEqual(
      INVALID,
    );
    expect([await x.live(a.person), await x.live(b.person)]).toEqual(before);
  });

  it("another person's right code on this person's ticket does not sign anyone in", async () => {
    const [a, b] = [await x.enrol("t2-a"), await x.enrol("t2-b")];
    const ta = await x.first(a);
    const before = [await x.live(a.person), await x.live(b.person)];
    expect(await x.refused(x.verify(ta, await x.code(b)))).toEqual(INVALID);
    expect(await x.refused(x.verify(ta, b.recovery[0] ?? ""))).toEqual(INVALID);
    expect([await x.live(a.person), await x.live(b.person)]).toEqual(before);
  });

  it("two parallel right calls on one ticket make exactly one session", async () => {
    const [a, b] = [await x.enrol("t3-a"), await x.enrol("t3-b")];
    const t = await x.first(a);
    const before = [await x.live(a.person), await x.live(b.person)] as [number, number];
    const c = await x.code(a);
    const both = await Promise.all([x.verify(t, c), x.verify(t, c)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(both.filter((r) => x.cookieOf(r.headers, SESSION))).toHaveLength(1);
    expect([await x.live(a.person), await x.live(b.person)]).toEqual([before[0] + 1, before[1]]);
  });

  it("an expired ticket, a used ticket, a used time step and a person who turned the step off in between all answer the same status, body and headers", async () => {
    const [a, b] = [await x.enrol("t4-a"), await x.enrol("t4-b")];
    const answers: string[] = [];
    const say = async (what: string, p: ReturnType<typeof x.post>) => {
      const r = await p;
      expect([what, r.status, r.json.code]).toEqual([what, 400, "invalid_second_step"]);
      expect(x.setCookie(r.headers, SESSION)).toBeUndefined();
      answers.push(JSON.stringify([r.status, r.raw, [...r.headers].sort()]));
    };
    const old = await x.first(b);
    await x.admin(
      sql`update second_step_tickets set created_at = created_at - interval '6 minutes', expires_at = expires_at - interval '6 minutes'
           where ticket_hash = ${hash(old.ticket)}`,
    );
    await say("expired ticket", x.verify(old, await x.code(b)));
    const t = await x.first(a);
    const c = await x.code(a);
    expect((await x.verify(t, c)).status).toBe(200);
    await say("used ticket", x.verify(t, await x.code(a)));
    const c2 = await x.code(a);
    expect((await x.verify(await x.first(a), c2)).status).toBe(200);
    await say("used time step", x.verify(await x.first(a), c2));
    const off = await x.first(b);
    const typed = await x.code(b);
    await x.admin(sql`delete from person_second_steps where person_id = ${b.person}::uuid`);
    await say("step turned off in between", x.verify(off, typed));
    expect(answers).toHaveLength(4);
    expect(new Set(answers).size).toBe(1);
  });

  it("a ticket of the setup purpose is refused by verify, and a verify ticket by setup", async () => {
    const [a, b] = [await x.signUp("t5-a"), await x.enrol("t5-b")];
    await x.require2(a);
    const ta = await x.first(a, "setup");
    const tb = await x.first(b);
    const before = [await x.live(a.person), await x.live(b.person)];
    expect(await x.refused(x.verify(ta, "123456"))).toEqual(INVALID);
    expect(await x.refused(x.verify(ta, await x.code(b)))).toEqual(INVALID);
    expect(await x.refused(x.post(SETUP, { ticket: tb.ticket }, { Cookie: tb.cookie }))).toEqual(
      INVALID,
    );
    expect(
      await x.refused(
        x.post(CONFIRM, { ticket: tb.ticket, code: await x.code(b) }, { Cookie: tb.cookie }),
      ),
    ).toEqual(INVALID);
    expect([await x.live(a.person), await x.live(b.person)]).toEqual(before);
  });
});
