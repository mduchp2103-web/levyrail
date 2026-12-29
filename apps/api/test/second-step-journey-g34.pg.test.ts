// REAL POSTGRES, ADR-041 (proposed): two groups of the two-step journey, "tries are counted before
// the code is read" and "recovery and a lost phone", over the routes as they are wired in-process.
// Every case has two accounts A and B, each from a real first sign-in, each client with two sites.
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
    pool: () => pgx.adminPool,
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

const CODES = "/v1/auth/second-step/recovery-codes";

describePg("two-step sign-in: tries are counted before the code is read", () => {
  const x = rig();

  it("twenty parallel wrong codes end at five counted; the sixth, right or wrong, is 429 with Retry-After", async () => {
    const [a, b] = [await x.enrol("par-a"), await x.enrol("par-b")];
    const tickets = [await x.first(a), await x.first(a), await x.first(a), await x.first(a)];
    const bad = await x.wrong(a.secret);
    const all = await Promise.all(
      tickets.flatMap((t) => Array.from({ length: 5 }, () => x.verify(t, bad))),
    );
    expect(all.filter((r) => r.status === 400)).toHaveLength(5);
    expect(all.filter((r) => r.status === 429)).toHaveLength(15);
    for (const typed of [await x.code(a), await x.wrong(a.secret)]) {
      const r = await x.verify(await x.first(a), typed);
      expect([r.status, r.json.code]).toEqual([429, "rate_limited"]);
      expect(x.setCookie(r.headers, SESSION)).toBeUndefined();
      const wait = Number(r.headers.get("Retry-After"));
      expect(wait).toBeGreaterThan(0);
      expect(wait).toBeLessThanOrEqual(900);
    }
    expect(await x.counted("second_step", b.person)).toEqual([]);
    expect((await x.verify(await x.first(b), await x.code(b))).status).toBe(200);
  });

  it("a new first step gives no new tries: the count is the person's, not the ticket's", async () => {
    const [a, b] = [await x.enrol("new-a"), await x.enrol("new-b")];
    for (let i = 0; i < 5; i++)
      expect(await x.refused(x.verify(await x.first(a), await x.wrong(a.secret)))).toEqual(INVALID);
    expect(await x.counted("second_step", a.person)).toEqual([5, 5]);
    const r = await x.verify(await x.first(a), await x.code(a));
    expect([r.status, r.json.code]).toEqual([429, "rate_limited"]);
    expect((await x.verify(await x.first(b), await x.code(b))).status).toBe(200);
  });

  it("the twenty-first wrong app code of a day is refused while a recovery code still signs in", async () => {
    const [a, b] = [await x.enrol("day-a"), await x.enrol("day-b")];
    await x.verify(await x.first(a), await x.wrong(a.secret));
    // Twenty tries of the day, in an earlier window of fifteen minutes.
    await x.admin(
      sql`update rate_limit_buckets set count = 20
           where bucket = ${`second_step:${a.person}`} and window_seconds = 86400`,
    );
    expect(await x.refused(x.verify(await x.first(a), await x.wrong(a.secret)))).toEqual(INVALID);
    expect(await x.refused(x.verify(await x.first(a), await x.code(a)))).toEqual(INVALID);
    expect((await x.verify(await x.first(a), a.recovery[0] ?? "")).status).toBe(200);
    expect((await x.verify(await x.first(b), await x.code(b))).status).toBe(200);
  });

  it("a right recovery code is not refused because of wrong app codes", async () => {
    const [a, b] = [await x.enrol("rok-a"), await x.enrol("rok-b")];
    for (let i = 0; i < 5; i++) await x.verify(await x.first(a), await x.wrong(a.secret));
    const blocked = await x.verify(await x.first(a), await x.code(a));
    expect(blocked.status).toBe(429);
    expect((await x.verify(await x.first(a), a.recovery[0] ?? "")).status).toBe(200);
    // B's recovery code is not A's.
    expect(await x.refused(x.verify(await x.first(a), b.recovery[0] ?? ""))).toEqual(INVALID);
  });

  it("five wrong recovery codes end the ticket and leave the person's app-code count as it was", async () => {
    const [a, b] = [await x.enrol("rec-a"), await x.enrol("rec-b")];
    await x.verify(await x.first(a), await x.wrong(a.secret));
    const before = await x.counted("second_step", a.person);
    expect(before).toEqual([1, 1]);
    const t = await x.first(a);
    for (let i = 0; i < 5; i++)
      expect(await x.refused(x.verify(t, "AAAA-AAAA-AAAA"))).toEqual(INVALID);
    // The ticket is over: a right code of either kind on it signs nobody in.
    expect(await x.refused(x.verify(t, a.recovery[0] ?? ""))).toEqual(INVALID);
    expect(await x.refused(x.verify(t, await x.code(a)))).toEqual(INVALID);
    expect(await x.counted("second_step", a.person)).toEqual(before);
    expect(await x.counted("second_step", b.person)).toEqual([]);
    expect((await x.verify(await x.first(a), a.recovery[0] ?? "")).status).toBe(200);
  });

  it("a time step that was accepted once is refused again, also when two requests race for it", async () => {
    const [a, b] = [await x.enrol("step-a"), await x.enrol("step-b")];
    const once = await x.code(a);
    expect((await x.verify(await x.first(a), once)).status).toBe(200);
    expect(await x.refused(x.verify(await x.first(a), once))).toEqual(INVALID);
    const [t1, t2] = [await x.first(b), await x.first(b)];
    const raced = await x.code(b);
    const both = await Promise.all([x.verify(t1, raced), x.verify(t2, raced)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await x.live(a.person)).toBe(2);
    expect(await x.live(b.person)).toBe(2);
  });
});

describePg("two-step sign-in: recovery and a lost phone", () => {
  const x = rig();
  type Answer = Awaited<ReturnType<typeof x.post>>;
  /** The session a second step answered, as its browser holds it. */
  const session = (r: Answer) => {
    expect(r.status).toBe(200);
    return {
      Cookie: `${SESSION}=${x.cookieOf(r.headers, SESSION) ?? ""}`,
      "X-CSRF-Token": VerifyResponse.parse(r.json).csrf_token,
    };
  };
  const status = async (h: Record<string, string>) =>
    (await x.app().request("/v1/auth/second-step", { headers: h })).json() as Promise<unknown>;
  const signedInAgo = async (person: string, minutes: number) => {
    // A session row takes no update but its revocation: the owner's triggers are off for this one.
    const c = await x.pool().connect();
    try {
      await c.query("set session_replication_role = replica");
      await c.query(
        "update sessions set signed_in_at = now() - make_interval(mins => $1) where person_id = $2 and revoked_at is null",
        [minutes, person],
      );
    } finally {
      await c.query("set session_replication_role = origin");
      c.release();
    }
  };

  it("a recovery code signs in once and is refused the second time; the step stays on; a mail is sent", async () => {
    const [a, b] = [await x.enrol("once-a"), await x.enrol("once-b")];
    const s = session(await x.verify(await x.first(a), a.recovery[0] ?? ""));
    expect(await x.refused(x.verify(await x.first(a), a.recovery[0] ?? ""))).toEqual(INVALID);
    expect(await x.refused(x.verify(await x.first(b), a.recovery[1] ?? ""))).toEqual(INVALID);
    expect(await status(s)).toEqual({ enabled: true, recovery_codes_left: 9 });
    expect((await x.verify(await x.first(a), await x.code(a))).status).toBe(200);
    expect((await x.verify(await x.first(b), b.recovery[0] ?? "")).status).toBe(200);
    // The mail is a row for the sender (the outbox of the second step), one per used code.
    const mails = (p: string) =>
      x.admin<{ c: number }>(
        sql`select count(*)::int as c from second_step_mails
             where person_id = ${p}::uuid and kind = 'recovery_code_used'`,
      );
    expect([(await mails(a.person))[0]?.c, (await mails(b.person))[0]?.c]).toEqual([1, 1]);
  });

  it("that session may replace the app without a code for fifteen minutes and not after", async () => {
    const [a, b] = [await x.enrol("lost-a"), await x.enrol("lost-b")];
    const sa = session(await x.verify(await x.first(a), a.recovery[0] ?? ""));
    const sb = session(await x.verify(await x.first(b), b.recovery[0] ?? ""));
    // Within the window: a new secret without a code, and the new app takes the place of the old.
    const begun = await x.post(SETUP, {}, sa);
    expect(begun.status).toBe(200);
    const { secret } = SecondStepSetupResponse.parse(begun.json);
    x.secrets().push(secret);
    const done = await x.post(CONFIRM, { code: x.codeAt(secret, await x.dbStep()) }, sa);
    expect(done.status).toBe(200);
    x.secrets().push(...SecondStepConfirmResponse.parse(done.json).recovery_codes);
    expect(await x.refused(x.verify(await x.first(a), await x.code(a)))).toEqual(INVALID);
    expect((await x.verify(await x.first(a), await x.code({ ...a, secret }))).status).toBe(200);
    // After it: B's recovery session, sixteen minutes old, gets no secret without a code.
    await signedInAgo(b.person, 16);
    const late = await x.post(SETUP, {}, sb);
    expect(late.status).not.toBe(200);
    expect(late.raw).not.toContain("otpauth");
    expect((await x.verify(await x.first(b), await x.code(b))).status).toBe(200);
  });

  it("a new set of recovery codes voids every older code", async () => {
    const [a, b] = [await x.enrol("set-a"), await x.enrol("set-b")];
    const sa = session(await x.verify(await x.first(a), await x.code(a)));
    const r = await x.post(CODES, { code: await x.code(a) }, sa);
    expect(r.status).toBe(200);
    const fresh = (r.json as { recovery_codes?: string[] }).recovery_codes ?? [];
    expect(fresh).toHaveLength(10);
    x.secrets().push(...fresh);
    for (const old of a.recovery)
      expect(await x.refused(x.verify(await x.first(a), old))).toEqual(INVALID);
    expect((await x.verify(await x.first(a), fresh[0] ?? "")).status).toBe(200);
    expect((await x.verify(await x.first(b), b.recovery[0] ?? "")).status).toBe(200);
  }, 60_000);

  it("setup with the step on and no code is refused and the active secret still works", async () => {
    const [a, b] = [await x.enrol("on-a"), await x.enrol("on-b")];
    const sa = session(await x.verify(await x.first(a), await x.code(a)));
    expect(await x.refused(x.post(SETUP, {}, sa))).toEqual(INVALID);
    expect(await x.refused(x.post(SETUP, { code: await x.code(b) }, sa))).toEqual(INVALID);
    expect((await x.verify(await x.first(a), await x.code(a))).status).toBe(200);
    expect((await x.verify(await x.first(b), await x.code(b))).status).toBe(200);
  });

  it("a pending secret older than fifteen minutes is refused by confirm", async () => {
    const [a, b] = [await x.signUp("stale-a"), await x.signUp("stale-b")];
    const secrets: string[] = [];
    for (const p of [a, b]) {
      const r = await x.post(SETUP, {}, { Cookie: p.cookie, "X-CSRF-Token": p.csrf });
      secrets.push(SecondStepSetupResponse.parse(r.json).secret);
    }
    x.secrets().push(...secrets);
    await x.admin(
      sql`update person_second_steps set pending_at = now() - interval '16 minutes' where person_id = ${a.person}::uuid`,
    );
    const confirm = async (p: typeof a, secret: string) =>
      x.post(
        CONFIRM,
        { code: x.codeAt(secret, await x.dbStep()) },
        { Cookie: p.cookie, "X-CSRF-Token": p.csrf },
      );
    expect(await x.refused(confirm(a, secrets[0] ?? ""))).toEqual(INVALID);
    expect(await status({ Cookie: a.cookie, "X-CSRF-Token": a.csrf })).toEqual({
      enabled: false,
      recovery_codes_left: 0,
    });
    expect((await confirm(b, secrets[1] ?? "")).status).toBe(200);
  });
});
