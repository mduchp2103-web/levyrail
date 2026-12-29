// REAL POSTGRES, ADR-041 (proposed) §2.4, §2.5, §2.7: the half of a sign-in between its two steps. Every
// case has two accounts A and B, each from a real first sign-in, each client with two sites. After
// every case no code, ticket, cookie value, secret or recovery code is in a log line, in the body
// of a refusal, or in a header other than the one Set-Cookie that carries it.
//
// TWO ADDITIONS TO MIGRATION 0206 ARE STOOD IN FOR HERE (`standIn`), and only here: 0206 does not
// name the person of a ticket, and a sealed value opens only with the person id (ADR-041 §3). The first
// group runs on 0206 as it is and shows the routes failing closed; the second runs with the two
// additions the routes need. When the migration has them, `standIn` and the first group go.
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

/** What 0206 needs, as thin wrappers over its own functions: nothing else of them changes. */
const standIn = `
  alter function second_step_try(text, text, text, text) rename to second_step_try_0206;
  create function second_step_try(p_ticket_hash text, p_browser_hash text, p_purpose text, p_kind text)
  returns table(status text, ticket_id uuid, db_step bigint, secret_sealed bytea, secret_key_id text,
                recovery_n smallint[], recovery_sealed bytea[], recovery_key_id text[], person_id uuid)
  language sql security definer set search_path = pg_catalog, public, pg_temp as $$
    select r.*, (select k.person_id from public.second_step_tickets k where k.id = r.ticket_id)
      from public.second_step_try_0206(p_ticket_hash, p_browser_hash, p_purpose, p_kind) r $$;
  create function second_step_setup_person(p_ticket_hash text, p_browser_hash text) returns uuid
  language sql security definer set search_path = pg_catalog, public, pg_temp as $$
    select k.person_id from public.second_step_tickets k
     where k.ticket_hash = p_ticket_hash and k.browser_hash = p_browser_hash and k.purpose = 'setup'
       and k.consumed_at is null and k.expires_at > clock_timestamp() and k.tries < 5 $$;
  revoke all on function second_step_try(text, text, text, text) from public;
  revoke all on function second_step_setup_person(text, text) from public;
  grant execute on function second_step_try(text, text, text, text) to levyrail_auth;
  grant execute on function second_step_setup_person(text, text) to levyrail_auth;`;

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

function rig(additions: boolean) {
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
    if (additions) await pgx.adminPool.query(standIn);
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

describePg("the ticket half on migration 0206 as it is (ADR-041, real Postgres)", () => {
  const x = rig(false);

  it("the link, the six-digit code and a provider's token answer a ticket and no session; B, without the step, signs in as before", async () => {
    const [a, b] = [await x.enrol("fs-a"), await x.signUp("fs-b")];
    const before = await x.live(a.person);

    const byLink = await x.post(LINK, { token: (await x.link(a.email)).token });
    const t = x.held(byLink, "required");
    expect(byLink.headers.get("Cache-Control")).toBe("no-store");
    expect(x.setCookie(byLink.headers, STEP)).toMatch(
      /^__Host-levyrail_second_step=[A-Za-z0-9_-]{43}; Path=\/; Secure; SameSite=Strict; HttpOnly; Max-Age=300$/,
    );
    // The browser's half is not the page's, and the database holds the hash of each.
    expect(t.cookie).not.toContain(t.ticket);
    const rows = await x.admin<{ row: string; ticket_hash: string; browser_hash: string }>(
      sql`select k::text as row, ticket_hash, browser_hash from second_step_tickets k where person_id = ${a.person}::uuid`,
    );
    expect(rows).toHaveLength(1);
    expect([rows[0]?.ticket_hash, rows[0]?.browser_hash]).toEqual([
      hash(t.ticket),
      hash(t.cookie.slice(STEP.length + 1)),
    ]);
    expect(rows[0]?.row).not.toContain(t.ticket);

    await x.link(a.email, { code: "482913" });
    x.held(await x.post(CODE, { email: a.email, code: "482913" }), "required");

    const google = await x.link(a.email, { google: `g-${a.person}` });
    const oauth = await x.post(LINK, { token: google.token }, { Cookie: google.cookie });
    x.held(oauth, "required");
    expect(x.setCookie(oauth.headers, OAUTH)).toContain("Max-Age=0");
    expect(await x.identities(a.person)).toEqual([]);
    expect(await x.live(a.person)).toBe(before);

    const plain = await x.post(LINK, { token: (await x.link(b.email)).token });
    expect(VerifyResponse.parse(plain.json).org.id).toBe(b.org);
    expect(x.setCookie(plain.headers, STEP)).toBeUndefined();
    await x.link(b.email, { code: "482914" });
    const typed = await x.post(CODE, { email: b.email, code: "482914" });
    expect(VerifyResponse.parse(typed.json).org.id).toBe(b.org);
    // The tickets are B's in no way: none was made for B.
    expect(
      await x.admin(sql`select 1 from second_step_tickets where person_id = ${b.person}::uuid`),
    ).toEqual([]);
  });

  it("an account that requires the step: `setup` for its member with none, nothing asked of B's", async () => {
    const [a, b] = [await x.signUp("rq-a"), await x.signUp("rq-b")];
    await x.require2(a);
    const r = await x.post(LINK, { token: (await x.link(a.email)).token });
    x.held(r, "setup");
    expect(x.setCookie(r.headers, STEP)).toMatch(/; Max-Age=900$/);
    const other = await x.post(LINK, { token: (await x.link(b.email)).token });
    expect(VerifyResponse.parse(other.json).org.id).toBe(b.org);
  });

  it("not wired: a held person gets the refusal of before and no session, and no route takes a ticket", async () => {
    const [a, b] = [await x.enrol("dk-a"), await x.signUp("dk-b")];
    const before = await x.live(a.person);
    const dark = x.makeApp({ tickets: false });
    const held = await x.post(LINK, { token: (await x.link(a.email)).token }, {}, dark);
    expect([held.status, held.json.code]).toEqual([400, "invalid_token"]);
    expect(await x.live(a.person)).toBe(before);
    const ok = await x.post(LINK, { token: (await x.link(b.email)).token }, {}, dark);
    expect(ok.status).toBe(200);
    const t = await x.first(a);
    expect((await x.verify(t, a.recovery[0] ?? "", dark)).status).toBe(404);
    expect(
      await x.refused(x.post(SETUP, { ticket: t.ticket }, { Cookie: t.cookie }, dark)),
    ).toEqual([401, "unauthorized"]);
  });

  it("0206 names no person for a ticket: verify and setup answer 503, never a session or a secret", async () => {
    const [a, b] = [await x.enrol("gap-a"), await x.signUp("gap-b")];
    await x.require2(b);
    const before = [await x.live(a.person), await x.live(b.person)];
    const down = [503, "service_unavailable"];
    expect(await x.refused(x.verify(await x.first(a), await x.code(a)))).toEqual(down);
    expect(await x.refused(x.verify(await x.first(a), a.recovery[0] ?? ""))).toEqual(down);
    const t = await x.first(b, "setup");
    expect(await x.refused(x.post(SETUP, { ticket: t.ticket }, { Cookie: t.cookie }))).toEqual(
      down,
    );
    expect([await x.live(a.person), await x.live(b.person)]).toEqual(before);
  });
});

describePg("the ticket half with the ticket's person named (ADR-041, real Postgres)", () => {
  const x = rig(true);

  it("a right code with the ticket and its cookie makes the session, once, in the ticket's own org", async () => {
    const [a, b] = [await x.enrol("ok-a"), await x.enrol("ok-b")];
    const t = await x.first(a);
    const c = await x.code(a);
    const r = await x.verify(t, `${c.slice(0, 3)} ${c.slice(3)}`);
    expect([r.status, r.json.code]).toEqual([200, undefined]);
    const body = VerifyResponse.parse(r.json);
    expect([body.org.id, body.user.email]).toEqual([a.org, a.email]);
    expect(x.setCookie(r.headers, SESSION)).toMatch(
      /; Path=\/; Secure; SameSite=Strict; HttpOnly; Max-Age=\d+$/,
    );
    expect(x.cookieOf(r.headers, CSRF)).toBe(body.csrf_token);
    expect(x.setCookie(r.headers, STEP)).toBe(
      `${STEP}=; Path=/; Secure; SameSite=Strict; HttpOnly; Max-Age=0`,
    );
    const cookie = `${SESSION}=${x.cookieOf(r.headers, SESSION) ?? ""}`;
    const me = await x.app().request("/v1/session", { headers: { Cookie: cookie } });
    expect(((await me.json()) as { org: { id: string } }).org.id).toBe(a.org);
    // The first step's time, and the step that was passed.
    const [row] = await x.admin(
      sql`select s.signed_in_at = k.created_at as first, s.second_step_via as via, s.second_step_at is not null as at
            from second_step_tickets k join sessions s on s.person_id = k.person_id and s.created_at = k.consumed_at
           where k.ticket_hash = ${hash(t.ticket)}`,
    );
    expect(row).toEqual({ first: true, via: "app", at: true });
    // Used: a second right code on it is refused, and B's own sign-in is not touched.
    expect(await x.refused(x.verify(t, await x.code(a)))).toEqual(INVALID);
    expect((await x.verify(await x.first(b), await x.code(b))).status).toBe(200);
  });

  it("A's ticket never answers for B: B's code, B's recovery code, B's cookie and B's ticket all fail", async () => {
    const [a, b] = [await x.enrol("x-a"), await x.enrol("x-b")];
    const [ta, tb] = [await x.first(a), await x.first(b)];
    const before = [await x.live(a.person), await x.live(b.person)];
    expect(await x.refused(x.verify(ta, await x.code(b)))).toEqual(INVALID);
    expect(await x.refused(x.verify(ta, b.recovery[0] ?? ""))).toEqual(INVALID);
    // Each half with the other person's, with either person's right code.
    for (const mixed of [
      { ticket: ta.ticket, cookie: tb.cookie },
      { ticket: tb.ticket, cookie: ta.cookie },
    ])
      for (const p of [a, b])
        expect(await x.refused(x.verify(mixed, await x.code(p)))).toEqual(INVALID);
    // Another browser of the same person is another browser.
    const again = await x.first(a);
    expect(
      await x.refused(x.verify({ ticket: ta.ticket, cookie: again.cookie }, await x.code(a))),
    ).toEqual(INVALID);
    // A body that names a person or an org is not a body of this route.
    for (const extra of [{ person_id: a.person }, { org_id: a.org }])
      expect(
        await x.refused(
          x.post(VERIFY, { ...extra, ticket: tb.ticket, code: "123456" }, { Cookie: tb.cookie }),
        ),
      ).toEqual([400, "validation_failed"]);
    expect([await x.live(a.person), await x.live(b.person)]).toEqual(before);
    // Only the one try that reached A's ticket with A's cookie counted; nobody spent B's.
    expect([
      await x.counted("second_step", a.person),
      await x.counted("second_step", b.person),
    ]).toEqual([[1, 1], []]);
    expect((await x.verify(ta, await x.code(a))).status).toBe(200);
    expect((await x.verify(tb, await x.code(b))).status).toBe(200);
  });

  it("every refusal has one status, body and set of headers", async () => {
    const [a, b] = [await x.enrol("un-a"), await x.enrol("un-b")];
    const answers: string[] = [];
    const say = async (what: string, p: ReturnType<typeof x.post>) => {
      const r = await p;
      expect([what, r.status]).toEqual([what, 400]);
      answers.push(JSON.stringify([r.status, r.raw, [...r.headers].sort()]));
    };
    const t = await x.first(a);
    await say("wrong code", x.verify(t, await x.wrong(a.secret)));
    await say("no code at all", x.verify(t, "not a code"));
    await say("no cookie", x.post(VERIFY, { ticket: t.ticket, code: await x.code(a) }));
    await say(
      "malformed cookie",
      x.verify({ ticket: t.ticket, cookie: `${STEP}=x` }, await x.code(a)),
    );
    await say(
      "two cookies",
      x.verify({ ticket: t.ticket, cookie: `${t.cookie}; ${t.cookie}` }, await x.code(a)),
    );
    await say("malformed ticket", x.verify({ ...t, ticket: "x" }, await x.code(a)));
    await say("empty ticket", x.verify({ ...t, ticket: "" }, await x.code(a)));
    await say("unknown ticket", x.verify({ ...t, ticket: token() }, await x.code(a)));
    const c = await x.code(a);
    expect((await x.verify(t, c)).status).toBe(200);
    await say("used ticket", x.verify(t, await x.code(a)));
    // The step A just used is spent on a new ticket too (neither helper is called again: both free it).
    const c2 = await x.code(a);
    expect((await x.verify(await x.first(a), c2)).status).toBe(200);
    await x.admin(sql`delete from rate_limit_buckets where bucket like ${"second_step:%"}`);
    await say("used time step", x.verify(await x.first(a), c2));

    const old = await x.first(b);
    await x.admin(
      sql`update second_step_tickets set created_at = created_at - interval '6 minutes', expires_at = expires_at - interval '6 minutes'
           where ticket_hash = ${hash(old.ticket)}`,
    );
    await say("expired ticket", x.verify(old, await x.code(b)));
    const off = await x.first(b);
    const typed = await x.code(b);
    await x.admin(sql`delete from person_second_steps where person_id = ${b.person}::uuid`);
    await say("step turned off in between", x.verify(off, typed));
    expect(new Set(answers).size).toBe(1);
    expect(answers).toHaveLength(12);
  });

  it("two right calls at once on one ticket make one session", async () => {
    const [a, b] = [await x.enrol("race-a"), await x.enrol("race-b")];
    const t = await x.first(a);
    const before = [await x.live(a.person), await x.live(b.person)] as [number, number];
    const c = await x.code(a);
    const both = await Promise.all([x.verify(t, c), x.verify(t, c)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect([await x.live(a.person), await x.live(b.person)]).toEqual([before[0] + 1, before[1]]);
  });

  it("five app codes: the sixth on the ticket is 400, on a new ticket 429 with Retry-After even when right; B is not counted", async () => {
    const [a, b] = [await x.enrol("six-a"), await x.enrol("six-b")];
    const t = await x.first(a);
    for (let i = 0; i < 5; i++)
      expect(await x.refused(x.verify(t, i === 4 ? "no code" : await x.wrong(a.secret)))).toEqual(
        INVALID,
      );
    expect(await x.refused(x.verify(t, await x.code(a)))).toEqual(INVALID);
    expect(await x.counted("second_step", a.person)).toEqual([5, 5]);
    const sixth = await x.verify(await x.first(a), await x.code(a));
    expect([sixth.status, sixth.json.code]).toEqual([429, "rate_limited"]);
    expect(x.setCookie(sixth.headers, SESSION)).toBeUndefined();
    const wait = Number(sixth.headers.get("Retry-After"));
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(900);
    expect((await x.verify(await x.first(b), await x.code(b))).status).toBe(200);
    // The phone's codes are spent for now; a recovery code still signs A in.
    expect((await x.verify(await x.first(a), a.recovery[0] ?? "")).status).toBe(200);
  });

  it("20 wrong codes at once on four tickets: five are compared, the rest refused", async () => {
    const [a, b] = [await x.enrol("par-a"), await x.enrol("par-b")];
    const tickets = [await x.first(a), await x.first(a), await x.first(a), await x.first(a)];
    const bad = await x.wrong(a.secret);
    const all = await Promise.all(
      tickets.flatMap((t) => Array.from({ length: 5 }, () => x.verify(t, bad))),
    );
    expect(all.filter((r) => r.status === 400)).toHaveLength(5);
    expect(all.filter((r) => r.status === 429)).toHaveLength(15);
    expect(await x.counted("second_step", b.person)).toEqual([]);
  });

  it("the 21st app code of a day is 400 even when right, while a recovery code signs in", async () => {
    const [a, b] = [await x.enrol("day-a"), await x.enrol("day-b")];
    await x.verify(await x.first(a), await x.wrong(a.secret));
    await x.admin(
      sql`update rate_limit_buckets set count = 20
           where bucket = ${`second_step:${a.person}`} and window_seconds = 86400`,
    );
    expect(await x.refused(x.verify(await x.first(a), await x.code(a)))).toEqual(INVALID);
    expect((await x.verify(await x.first(a), a.recovery[0] ?? "")).status).toBe(200);
    expect((await x.verify(await x.first(b), await x.code(b))).status).toBe(200);
  });

  it("a recovery code never counts in the app's buckets, works once, and five wrong ones end the ticket only", async () => {
    const [a, b] = [await x.enrol("rec-a"), await x.enrol("rec-b")];
    const t = await x.first(a);
    for (let i = 0; i < 5; i++)
      expect(await x.refused(x.verify(t, "AAAA-AAAA-AAAA"))).toEqual(INVALID);
    expect(await x.refused(x.verify(t, a.recovery[0] ?? ""))).toEqual(INVALID);
    // Typed in lower case with spaces, and 0, 1 and 8 for O, I and B.
    const typed = (a.recovery[0] ?? "")
      .toLowerCase()
      .replaceAll("-", " ")
      .replaceAll("o", "0")
      .replaceAll("i", "1")
      .replaceAll("b", "8");
    expect((await x.verify(await x.first(a), typed)).status).toBe(200);
    expect(await x.refused(x.verify(await x.first(a), a.recovery[0] ?? ""))).toEqual(INVALID);
    expect(await x.counted("second_step", a.person)).toEqual([]);
    const [s] = await x.admin(
      sql`select second_step_via as via from sessions where person_id = ${a.person}::uuid
           order by created_at desc limit 1`,
    );
    expect(s).toEqual({ via: "recovery" });
    // The step stays on, and the app still works.
    expect((await x.verify(await x.first(a), await x.code(a))).status).toBe(200);
    expect(await x.counted("second_step", b.person)).toEqual([]);
  });

  it("a `setup` ticket sets the step up and signs in; it is no credential for verify, nor a verify ticket for it", async () => {
    const [a, b] = [await x.signUp("set-a"), await x.enrol("set-b")];
    await x.require2(a);
    const t = await x.first(a, "setup");
    const before = await x.live(a.person);
    const cookie = { Cookie: t.cookie };
    expect(await x.refused(x.verify(t, "123456"))).toEqual(INVALID);
    const tb = await x.first(b);
    expect(await x.refused(x.post(SETUP, { ticket: tb.ticket }, { Cookie: tb.cookie }))).toEqual(
      INVALID,
    );
    expect(
      await x.refused(
        x.post(CONFIRM, { ticket: tb.ticket, code: await x.code(b) }, { Cookie: tb.cookie }),
      ),
    ).toEqual(INVALID);
    // The other browser's cookie, and none.
    expect(await x.refused(x.post(SETUP, { ticket: t.ticket }, { Cookie: tb.cookie }))).toEqual(
      INVALID,
    );
    expect(await x.refused(x.post(SETUP, { ticket: t.ticket }))).toEqual(INVALID);
    expect(await x.refused(x.post(SETUP, { ticket: t.ticket, code: "123456" }, cookie))).toEqual([
      400,
      "validation_failed",
    ]);
    // Nothing pending yet.
    expect(await x.refused(x.post(CONFIRM, { ticket: t.ticket, code: "123456" }, cookie))).toEqual(
      INVALID,
    );

    const made = await x.post(SETUP, { ticket: t.ticket }, cookie);
    const { secret } = SecondStepSetupResponse.parse(made.json);
    x.secrets().push(secret);
    expect(
      await x.refused(x.post(CONFIRM, { ticket: t.ticket, code: await x.wrong(secret) }, cookie)),
    ).toEqual(INVALID);
    expect(await x.live(a.person)).toBe(before);
    const right = { ticket: t.ticket, code: x.codeAt(secret, await x.dbStep()) };
    const r = await x.post(CONFIRM, right, cookie);
    expect([r.status, r.json.code]).toEqual([200, undefined]);
    const out = SecondStepConfirmResponse.parse(r.json);
    x.secrets().push(...out.recovery_codes);
    expect(out.session.org.id).toBe(a.org);
    expect(x.cookieOf(r.headers, CSRF)).toBe(out.session.csrf_token);
    expect(x.cookieOf(r.headers, STEP)).toBe("");
    // The new session is the only one, and it says so to the routes of a signed-in person.
    expect(await x.live(a.person)).toBe(1);
    const s = await x.app().request("/v1/auth/second-step", {
      headers: {
        Cookie: `${SESSION}=${x.cookieOf(r.headers, SESSION) ?? ""}`,
        "X-CSRF-Token": out.session.csrf_token,
      },
    });
    expect(await s.json()).toEqual({ enabled: true, recovery_codes_left: 10 });
    // Dead with the confirmation; the next sign-in asks for the app, and the new codes work.
    expect(await x.refused(x.post(SETUP, { ticket: t.ticket }, cookie))).toEqual(INVALID);
    expect(await x.refused(x.post(CONFIRM, right, cookie))).toEqual(INVALID);
    expect((await x.verify(await x.first(a), out.recovery_codes[9] ?? "")).status).toBe(200);
  });

  it("setup and confirm: no ticket and no session is 401; a ticket beside a session is refused; five tries, then 429", async () => {
    const [a, b] = [await x.signUp("no-a"), await x.signUp("no-b")];
    await x.require2(a);
    for (const [path, body] of [
      [SETUP, {}],
      [CONFIRM, { code: "123456" }],
      [CONFIRM, "x"],
    ] as const)
      expect((await x.post(path, body)).status).toBe(401);
    const t = await x.first(a, "setup");
    expect(
      await x.refused(
        x.post(
          SETUP,
          { ticket: t.ticket },
          { Cookie: `${b.cookie}; ${t.cookie}`, "X-CSRF-Token": b.csrf },
        ),
      ),
    ).toEqual(INVALID);
    const cookie = { Cookie: t.cookie };
    const { secret } = SecondStepSetupResponse.parse(
      (await x.post(SETUP, { ticket: t.ticket }, cookie)).json,
    );
    x.secrets().push(secret);
    for (let i = 0; i < 5; i++)
      expect(
        await x.refused(x.post(CONFIRM, { ticket: t.ticket, code: await x.wrong(secret) }, cookie)),
      ).toEqual(INVALID);
    const next = await x.first(a, "setup");
    const sixth = await x.post(
      CONFIRM,
      { ticket: next.ticket, code: x.codeAt(secret, await x.dbStep()) },
      { Cookie: next.cookie },
    );
    expect(sixth.status).toBe(429);
    expect(sixth.headers.get("Retry-After")).toMatch(/^[1-9][0-9]*$/);
    expect(await x.counted("second_step_confirm", b.person)).toEqual([]);
  });

  it("a provider's identity is linked by the second step only; a conflict is 400 and leaves nothing", async () => {
    const [a, b] = [await x.enrol("id-a"), await x.enrol("id-b")];
    const google = async (p: Enrolled, subject: string) => {
      const l = await x.link(p.email, { google: subject });
      return x.held(await x.post(LINK, { token: l.token }, { Cookie: l.cookie }), "required");
    };
    const subject = `g-${a.person}`;
    const [ta, tb] = [await google(a, subject), await google(b, subject)];
    expect(await x.refused(x.verify(ta, await x.wrong(a.secret)))).toEqual(INVALID);
    expect(await x.identities(a.person)).toEqual([]);
    expect((await x.verify(ta, await x.code(a))).status).toBe(200);
    expect(await x.identities(a.person)).toEqual([subject]);
    const before = await x.live(b.person);
    expect(await x.refused(x.verify(tb, b.recovery[0] ?? ""))).toEqual(INVALID);
    expect([await x.identities(b.person), await x.live(b.person)]).toEqual([[], before]);
    // Rolled back whole: B's recovery code is still good.
    expect((await x.verify(await x.first(b), b.recovery[0] ?? "")).status).toBe(200);
  });

  it("an account locked, or a person deleted, between the steps gets no session", async () => {
    const [a, b] = [await x.enrol("lk-a"), await x.enrol("lk-b")];
    const [ta, tb] = [await x.first(a), await x.first(b)];
    const before = [await x.live(a.person), await x.live(b.person)];
    await x.admin(sql`select 1 from lock_account(${a.org}::uuid, 'ops', 'test')`);
    expect(await x.refused(x.verify(ta, await x.code(a)))).toEqual([403, "account_locked"]);
    await x.admin(sql`update people set deleted_at = now() where id = ${b.person}::uuid`);
    expect(await x.refused(x.verify(tb, await x.code(b)))).toEqual(INVALID);
    expect([await x.live(a.person), await x.live(b.person)]).toEqual(before);
  });

  it("no key, or a row that does not open (B's copied to A): 503 for that person only, and no session", async () => {
    const [a, b] = [await x.enrol("key-a"), await x.enrol("key-b")];
    const before = await x.live(a.person);
    const down = [503, "service_unavailable"];
    expect(
      await x.refused(x.verify(await x.first(a), await x.code(a), x.makeApp({ key: null }))),
    ).toEqual(down);
    await x.admin(
      sql`update person_second_steps x set secret_sealed = y.secret_sealed from person_second_steps y
           where x.person_id = ${a.person}::uuid and y.person_id = ${b.person}::uuid`,
    );
    await x.admin(
      sql`update person_recovery_codes x set code_sealed = y.code_sealed from person_recovery_codes y
           where x.person_id = ${a.person}::uuid and y.person_id = ${b.person}::uuid and x.n = y.n`,
    );
    for (const typed of [await x.code(b), b.recovery[0] ?? ""])
      expect(await x.refused(x.verify(await x.first(a), typed))).toEqual(down);
    expect(await x.live(a.person)).toBe(before);
    expect((await x.verify(await x.first(b), await x.code(b))).status).toBe(200);
  });

  it("a database error is 503 and logs its SQLSTATE only", async () => {
    const [a, b] = [await x.enrol("log-a"), await x.enrol("log-b")];
    const [ta, tb] = [await x.first(a), await x.first(b)];
    const fn = "second_step_finish(uuid, text, text, bigint, integer, text, text, interval)";
    await x.admin(sql.raw(`revoke execute on function ${fn} from levyrail_auth`));
    try {
      expect(await x.refused(x.verify(ta, await x.code(a)))).toEqual([503, "service_unavailable"]);
    } finally {
      await x.admin(sql.raw(`grant execute on function ${fn} to levyrail_auth`));
    }
    expect(x.logs()).toEqual(["second step verify: failed (42501)"]);
    expect((await x.verify(tb, await x.code(b))).status).toBe(200);
  });
});
