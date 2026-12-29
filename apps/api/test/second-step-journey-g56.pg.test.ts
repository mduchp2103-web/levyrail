// REAL POSTGRES, ADR-041 (proposed): the journey cases "the first step is not weakened" and "two
// organizations, two people" of tests/e2e/two-step-journey.test.ts, over the routes in one process.
// Every case has two people A and B of two accounts, each from a real first sign-in, each client
// with two sites. The rig is the one of second-step-ticket.pg.test.ts, with the client routes wired.
import { createHash, randomBytes, randomInt } from "node:crypto";
import {
  SecondStepConfirmResponse,
  SecondStepSetupResponse,
  SecondStepTicketResponse,
  VerifyResponse,
} from "@levyrail/contracts/api";
import { type Db, addClientOrg, cmsSites, createMagicLink } from "@levyrail/db";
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
import { dbClientsStore } from "../src/db-clients-store.js";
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
      rateLimit: { ipHashKey: "k".repeat(32), socketAddress: () => "203.0.113.7" },
      clients: dbClientsStore(pgx.app, authDb),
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
    authDb: () => authDb,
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

describePg(
  "two-step sign-in: the first step and two organizations (ADR-041, real Postgres)",
  () => {
    const x = rig();
    const STATUS = "/v1/auth/second-step";
    const DISABLE = "/v1/auth/second-step/disable";
    const RECOVERY = "/v1/auth/second-step/recovery-codes";
    const SWITCH = "/v1/session/client";

    interface Signed {
      cookie: string;
      csrf: string;
      id: string;
      secret: string;
    }
    const signed = (r: Awaited<ReturnType<typeof x.post>>): Signed => {
      expect([r.status, r.json.code]).toEqual([200, undefined]);
      const v = x.cookieOf(r.headers, SESSION) ?? "";
      expect(v).not.toBe("");
      return {
        cookie: `${SESSION}=${v}`,
        csrf: (r.json as { csrf_token?: string }).csrf_token ?? "",
        id: v.split(".")[0] ?? "",
        secret: v.split(".")[1] ?? "",
      };
    };
    const ofFirst = (p: Person): Signed => {
      const v = p.cookie.slice(SESSION.length + 1);
      return {
        cookie: p.cookie,
        csrf: p.csrf,
        id: v.split(".")[0] ?? "",
        secret: v.split(".")[1] ?? "",
      };
    };
    /** Both steps of a person with the step on. */
    const signIn = async (p: Enrolled) => signed(await x.verify(await x.first(p), await x.code(p)));
    const h = (s: Signed) => ({ Cookie: s.cookie, "X-CSRF-Token": s.csrf });
    const status = async (s: Signed) => {
      const r = await x.app().request(STATUS, {
        headers: { Cookie: s.cookie, "X-CSRF-Token": s.csrf },
      });
      const raw = await r.text();
      return { status: r.status, raw, json: JSON.parse(raw) as Record<string, unknown> };
    };
    /** A second client of the person's account, with two sites. */
    const second = async (p: Person, s: Signed) => {
      const got = await addClientOrg(x.authDb(), {
        sessionId: s.id,
        secretHash: hash(s.secret),
        name: "Second",
        maxClients: 3,
        budgetCurrency: "USD",
        budgetLimitMicros: 5_000_000n,
        idempotencyKey: `add-${p.org}`,
        fingerprint: hash(p.org),
      });
      if (got.kind !== "added") throw new Error(`no second client: ${got.kind}`);
      for (const k of [1, 2])
        await x.admin(
          sql`insert into cms_sites (id, org_id, kind, base_url, credential_ref)
            values (gen_random_uuid(), ${got.orgId}::uuid, 'wordpress', ${`https://${got.orgId.slice(0, 8)}-${String(k)}.example`}, ${`WP_${String(k)}`})`,
        );
      return got.orgId;
    };
    const sessionRow = async (id: string) =>
      (
        await x.admin<{ org: string; passed: boolean; live: boolean }>(
          sql`select org_id::text as org, second_step_at is not null as passed, revoked_at is null as live
              from sessions where id = ${id}::uuid`,
        )
      )[0];
    const stepRows = async (person: string) =>
      (
        await x.admin<{ c: number }>(
          sql`select count(*)::int as c from person_second_steps where person_id = ${person}::uuid`,
        )
      )[0]?.c;

    // ---- the first step is not weakened ----

    it.todo(
      // The provider's callback needs a provider's answer: it is not reachable in one process. The
      // linking half is the next case.
      "the OAuth callback is unchanged and links no provider identity until the second step is passed",
    );

    it("an OAuth first step that is never finished leaves no linked identity and no session", async () => {
      const [a, b] = [await x.enrol("of-a"), await x.signUp("of-b")];
      const before = [await x.live(a.person), await x.live(b.person)];
      // A: the provider's token is spent at the first step and the second never comes.
      const la = await x.link(a.email, { google: `g-${a.person}` });
      x.held(await x.post(LINK, { token: la.token }, { Cookie: la.cookie }), "required");
      // B, without the step: the provider's token is never brought back by the browser.
      const lb = await x.link(b.email, { google: `g-${b.person}` });
      expect(await x.refused(x.post(LINK, { token: lb.token }))).not.toEqual([200, undefined]);
      expect([await x.identities(a.person), await x.identities(b.person)]).toEqual([[], []]);
      expect([await x.live(a.person), await x.live(b.person)]).toEqual(before);
    });

    it("a locked account gets no ticket, and an account locked between the steps gets no session", async () => {
      const [a, b] = [await x.enrol("lo-a"), await x.enrol("lo-b")];
      const tb = await x.first(b);
      const before = [await x.live(a.person), await x.live(b.person)];
      await x.admin(sql`select 1 from lock_account(${a.org}::uuid, 'ops', 'test')`);
      const r = await x.post(LINK, { token: (await x.link(a.email)).token });
      expect((r.json as { ticket?: string }).ticket).toBeUndefined();
      expect([x.setCookie(r.headers, STEP), x.setCookie(r.headers, SESSION)]).toEqual([
        undefined,
        undefined,
      ]);
      expect(r.status).not.toBe(200);
      await x.admin(sql`select 1 from lock_account(${b.org}::uuid, 'ops', 'test')`);
      expect(await x.refused(x.verify(tb, await x.code(b)))).toEqual([403, "account_locked"]);
      expect([await x.live(a.person), await x.live(b.person)]).toEqual(before);
    });

    it("a person deleted between the steps gets no session", async () => {
      const [a, b] = [await x.enrol("de-a"), await x.enrol("de-b")];
      const [ta, tb] = [await x.first(a), await x.first(b)];
      const before = await x.live(a.person);
      await x.admin(sql`update people set deleted_at = now() where id = ${a.person}::uuid`);
      expect(await x.refused(x.verify(ta, await x.code(a)))).toEqual(INVALID);
      expect(await x.refused(x.verify(ta, a.recovery[0] ?? ""))).toEqual(INVALID);
      expect(await x.live(a.person)).toBe(before);
      // The other person's sign-in is untouched.
      signed(await x.verify(tb, await x.code(b)));
    });

    it("a person without the step, in an account that does not require it, signs in as before", async () => {
      const [a, b] = [await x.enrol("nb-a"), await x.signUp("nb-b")];
      const r = await x.post(LINK, { token: (await x.link(b.email)).token });
      const s = signed(r);
      expect((r.json as { ticket?: string; second_step?: string }).ticket).toBeUndefined();
      expect((r.json as { second_step?: string }).second_step).toBeUndefined();
      expect(x.setCookie(r.headers, STEP)).toBeUndefined();
      expect(x.setCookie(r.headers, CSRF)).toBeDefined();
      expect(await sessionRow(s.id)).toEqual({ org: b.org, passed: false, live: true });
      expect((await status(s)).json).toEqual({ enabled: false, recovery_codes_left: 0 });
      // A, with the step on, is held at the same route.
      await x.first(a);
    });

    // ---- two organizations, two people ----

    it("a person in both organizations has one step, and one phone serves both", async () => {
      const [a, b] = [await x.enrol("bo-a"), await x.enrol("bo-b")];
      const [sa, sb] = [await signIn(a), await signIn(b)];
      const [a2, b2] = [await second(a, sa), await second(b, sb)];
      expect([await stepRows(a.person), await stepRows(b.person)]).toEqual([1, 1]);
      for (const [p, s, org2] of [
        [a, sa, a2],
        [b, sb, b2],
      ] as const) {
        const moved = signed(await x.post(SWITCH, { client_id: org2 }, h(s)));
        expect(await sessionRow(moved.id)).toEqual({ org: org2, passed: true, live: true });
        expect((await status(moved)).json).toEqual({
          enabled: true,
          recovery_codes_left: p.recovery.length,
        });
        // The same secret passes the second step of the next sign-in.
        await signIn(p);
        expect(await stepRows(p.person)).toBe(1);
      }
    });

    it("organization A's person never reads, confirms, disables or resets organization B's person's step", async () => {
      const [a, b] = [await x.enrol("nr-a"), await x.enrol("nr-b")];
      const sa = await signIn(a);
      const row = () =>
        x.admin(
          sql`select (to_jsonb(s) - 'last_step')::text as j from person_second_steps s where person_id = ${b.person}::uuid`,
        );
      const rowBefore = await row();
      expect(rowBefore.length).toBe(1);
      const read = await status(sa);
      expect(read.json).toEqual({ enabled: true, recovery_codes_left: a.recovery.length });
      // B's codes in A's session are wrong codes: nothing of A's or B's changes.
      for (const path of [CONFIRM, DISABLE, RECOVERY]) {
        expect(await x.refused(x.post(path, { code: await x.code(b) }, h(sa)))).not.toEqual([
          200,
          undefined,
        ]);
        expect(await x.refused(x.post(path, { code: b.recovery[0] ?? "" }, h(sa)))).not.toEqual([
          200,
          undefined,
        ]);
      }
      expect(await row()).toEqual(rowBefore);
      expect([await stepRows(a.person), await stepRows(b.person)]).toEqual([1, 1]);
      // B's app and B's recovery code still sign B in.
      await signIn(b);
      signed(await x.verify(await x.first(b), b.recovery[0] ?? ""));
    });

    it("the status route shows only the caller's own `enabled` and count, never a secret", async () => {
      const [a, b] = [await x.enrol("st-a"), await x.signUp("st-b")];
      // A spends one recovery code: A's count moves and B's does not.
      const sa = signed(await x.verify(await x.first(a), a.recovery[0] ?? ""));
      const [ra, rb] = [await status(sa), await status(ofFirst(b))];
      expect([ra.status, rb.status]).toEqual([200, 200]);
      expect(ra.json).toEqual({ enabled: true, recovery_codes_left: a.recovery.length - 1 });
      expect(rb.json).toEqual({ enabled: false, recovery_codes_left: 0 });
      for (const raw of [ra.raw, rb.raw])
        for (const s of [a.secret, ...a.recovery, a.person, b.person])
          expect(raw.includes(s)).toBe(false);
      expect((await x.app().request(STATUS)).status).toBe(401);
    });

    it("a client switch keeps `second_step` and does not ask again", async () => {
      const [a, b] = [await x.enrol("ks-a"), await x.enrol("ks-b")];
      const [sa, sb] = [await signIn(a), await signIn(b)];
      const [a2, b2] = [await second(a, sa), await second(b, sb)];
      // A's account requires the step; B's does not.
      await x.require2(a);
      const ma = await x.post(SWITCH, { client_id: a2 }, h(sa));
      const moved = signed(ma);
      expect((ma.json as { ticket?: string }).ticket).toBeUndefined();
      expect(x.setCookie(ma.headers, STEP)).toBeUndefined();
      expect(await sessionRow(moved.id)).toEqual({ org: a2, passed: true, live: true });
      expect((await sessionRow(sa.id))?.live).toBe(false);
      // And back, still without a code.
      const back = signed(await x.post(SWITCH, { client_id: a.org }, h(moved)));
      expect(await sessionRow(back.id)).toEqual({ org: a.org, passed: true, live: true });
      // A's session never reaches B's client, and B's switch is B's own.
      expect(await x.refused(x.post(SWITCH, { client_id: b2 }, h(back)))).toEqual([
        404,
        "not_found",
      ]);
      const mb = signed(await x.post(SWITCH, { client_id: b2 }, h(sb)));
      expect(await sessionRow(mb.id)).toEqual({ org: b2, passed: true, live: true });
    });

    it("a client switch racing a revocation leaves no live session", async () => {
      const [a, b] = [await x.enrol("rr-a"), await x.enrol("rr-b")];
      const [sa, sb] = [await signIn(a), await signIn(b)];
      const [a2, b2] = [await second(a, sa), await second(b, sb)];
      const liveB = await x.live(b.person);
      const revoke = () =>
        x.admin(
          sql`update sessions set revoked_at = now() where person_id = ${a.person}::uuid and revoked_at is null`,
        );
      // Three rounds, each a new sign-in: the switch and the revocation of every session at once.
      let s = sa;
      for (let round = 0; round < 3; round++) {
        const [r] = await Promise.all([
          x.post(SWITCH, { client_id: round % 2 === 0 ? a2 : a.org }, h(s)),
          revoke(),
        ]);
        expect([200, 401]).toContain(r.status);
        await revoke();
        expect(await x.live(a.person)).toBe(0);
        const born = x.cookieOf(r.headers, SESSION);
        if (born !== undefined && born !== "")
          expect((await status({ ...s, cookie: `${SESSION}=${born}` })).status).not.toBe(200);
        expect((await status(s)).status).not.toBe(200);
        // The app's codes are counted per person: three sign-ins stay under the five of a window.
        if (round < 2) s = await signIn(a);
      }
      // After the revocation, a switch with the dead session makes none.
      await revoke();
      expect(await x.refused(x.post(SWITCH, { client_id: a2 }, h(s)))).toEqual([
        401,
        "unauthorized",
      ]);
      expect(await x.live(a.person)).toBe(0);
      // B's sessions are B's own.
      expect(await x.live(b.person)).toBe(liveB);
      signed(await x.post(SWITCH, { client_id: b2 }, h(sb)));
    });
  },
);
