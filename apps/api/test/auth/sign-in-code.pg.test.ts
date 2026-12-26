// REAL POSTGRES: `POST /v1/auth/sign-in-code/verify` and the code in the sign-in e-mail
// (ADR-005b §2 and §5), as the routes run in production: the sign-in through the auth pool
// (`levyrail_auth`), every other statement through the tenant pool (`levyrail_app`, RLS applies).
// Two people in two orgs throughout (hard rule 16). The route's own cases are the ADR's §5 numbers
// 1 to 3, 5, 6, 7, 10 and the request route's e-mail; the database function's are C1's.
import * as schema from "@levyrail/db";
import type { Db } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../../packages/db/test/pg.js";
import { FakeEmailSender } from "../../src/auth/email-sender.js";
import { fakeHumanCheck } from "../../src/auth/human-check.js";
import { keyedHash } from "../../src/auth/identity.js";
import { registerMagicLinkRequest } from "../../src/auth/magic-link.js";
import { registerMagicLinkVerify } from "../../src/auth/magic-link-verify.js";
import { registerSessionRoutes } from "../../src/auth/session.js";
import { registerSignInCodeVerify } from "../../src/auth/sign-in-code-verify.js";
import { SignInCodeCounter } from "../../src/signin-code-counter.js";
import { awaitSafeWindow } from "./window-guard.js";

const SECRET = "s".repeat(40);
const KEY = "k".repeat(32);
const ORIGIN = "https://app.example.com";

describePg("the six-digit sign-in code on real Postgres", () => {
  let pgx: FreshPostgres;
  let authPool: pg.Pool;
  let auth: Db;
  const mail = new FakeEmailSender();
  const logged: string[] = [];

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 20 });
    // Idle clients are terminated when the test database is dropped; that is expected.
    authPool.on("error", () => undefined);
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
    // The per-IP bucket is the clock hour of the database; a run that crossed it would restart.
    const r: unknown = await pgx.admin.execute(
      sql`select (3600 - (extract(epoch from clock_timestamp())::bigint % 3600))::int as left`,
    );
    const left = (r as { rows: { left: number }[] }).rows[0]?.left ?? 0;
    if (left <= 20) await new Promise((done) => setTimeout(done, (left + 1) * 1000));
  }, 60_000);
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  const counters = new WeakMap<Hono, SignInCodeCounter>();
  let ipN = 0;
  /** The three routes on one app, each test on its own client address (its own per-IP bucket). */
  const build = (
    perHour = 100,
    over: {
      signupsOpen?: boolean;
      signupsPerIpDay?: number;
      ip?: string;
      db?: typeof pgx.app;
    } = {},
  ) => {
    const app = new Hono();
    const ip = over.ip ?? `203.0.113.${String(++ipN)}`;
    const common = {
      authDb: auth,
      db: over.db ?? pgx.app,
      sessionSecret: SECRET,
      ipHashKey: KEY,
      signupsPerIpDay: over.signupsPerIpDay ?? 500,
      ...(over.signupsOpen === undefined ? {} : { signupsOpen: over.signupsOpen }),
      verifyIpPerHour: perHour,
      freeBudgetMicros: 5_000_000n,
      socketAddress: () => ip,
      logger: { error: (m: string) => logged.push(m) },
    };
    registerMagicLinkRequest(app, {
      authDb: auth,
      limitDb: pgx.app,
      magicLinkIpPerHour: 1_000,
      humanCheck: fakeHumanCheck(),
      emailSender: mail,
      ipHashKey: KEY,
      appOrigin: ORIGIN,
      signInCodeSecret: SECRET,
      socketAddress: () => ip,
      logger: { error: (m: string) => logged.push(m) },
    });
    registerMagicLinkVerify(app, common);
    const counter = new SignInCodeCounter();
    counters.set(app, counter);
    registerSignInCodeVerify(app, common, counter);
    registerSessionRoutes(app, { db: pgx.app, sessionSecret: SECRET });
    return app;
  };

  let n = 0;
  const fresh = (name: string) => `${name}${String(++n)}@example.com`;
  /** Asks for a link through the real request route and reads the e-mail the fake sender got. */
  const request = async (
    app: Hono,
    email: string,
  ): Promise<{ code: string; token: string; text: string }> => {
    const before = mail.sent.length;
    const res = await app.request("/v1/auth/magic-link", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, turnstile_token: "fake-human-token" }),
    });
    expect(res.status).toBe(202);
    await expect.poll(() => mail.sent.length).toBeGreaterThan(before);
    const message = mail.sent.filter((m) => m.to === email).at(-1);
    if (message === undefined) throw new Error("no e-mail was sent");
    const code = /type this code on the sign-in page: (\d{6})/.exec(message.text)?.[1];
    const token = /#token=([A-Za-z0-9_-]{43})/.exec(message.text)?.[1];
    if (code === undefined || token === undefined) throw new Error("no code or link in the e-mail");
    return { code, token, text: message.text };
  };
  const post = async (app: Hono, route: string, body: unknown, headers = {}): Promise<Response> =>
    await app.request(route, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const verifyCode = (app: Hono, email: string, code: string) =>
    post(app, "/v1/auth/sign-in-code/verify", { email, code });
  const verifyLink = (app: Hono, token: string) =>
    post(app, "/v1/auth/magic-link/verify", { token });
  const cookies = (res: Response): string =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  const wrongCode = (right: string): string => (right === "000000" ? "000001" : "000000");
  const sessions = async (): Promise<number> => {
    const r: unknown = await pgx.admin.execute(sql`select count(*)::int as n from sessions`);
    return (r as { rows: { n: number }[] }).rows[0]?.n ?? -1;
  };
  const shape = async (res: Response) => ({
    status: res.status,
    body: await res.text(),
    type: res.headers.get("Content-Type"),
    cache: res.headers.get("Cache-Control"),
    cookies: res.headers.getSetCookie(),
  });

  it("the e-mail carries the link and a six-digit code under it, the same text for a new and a known address", async () => {
    const app = build();
    const ann = fresh("ann");
    const first = await request(app, ann);
    expect((await verifyCode(app, ann, first.code)).status).toBe(200); // now a known address
    const again = await request(app, ann);
    const other = await request(app, fresh("bob"));
    const shapeOf = (t: string) => t.replace(/\d{6}/, "<code>").replace(/#token=\S+/, "#token=<t>");
    expect(shapeOf(first.text)).toBe(shapeOf(again.text));
    expect(shapeOf(first.text)).toBe(shapeOf(other.text));
    expect(first.text.indexOf("#token=")).toBeLessThan(first.text.indexOf(first.code));
    expect(first.text).toContain("Do not give it to anyone. Levyrail never asks you for it.");
  });

  it("two people, two orgs: each code signs in its own person; a session never shows the other's address or org", async () => {
    const app = build();
    const ann = fresh("ann");
    const bob = fresh("bob");
    const a = await request(app, ann);
    const b = await request(app, bob);
    const ra = await verifyCode(app, ann, a.code);
    const rb = await verifyCode(app, bob, b.code);
    expect([ra.status, rb.status]).toEqual([200, 200]);
    const orgB = ((await rb.clone().json()) as { org: { id: string } }).org.id;
    const orgA = ((await ra.clone().json()) as { org: { id: string } }).org.id;
    expect(orgA).not.toBe(orgB);
    const me = await app.request("/v1/session", { headers: { Cookie: cookies(ra) } });
    const text = await me.text();
    expect(me.status).toBe(200);
    expect(text).toContain(ann);
    expect(text).not.toContain(bob);
    expect(text).not.toContain(orgB);
  });

  it("person A's code cannot sign in person B, and the failed try does not spend A's code", async () => {
    const app = build();
    const ann = fresh("ann");
    const bob = fresh("bob");
    const a = await request(app, ann);
    await request(app, bob);
    const before = await sessions();
    const crossed = await verifyCode(app, bob, a.code);
    expect(crossed.status).toBe(400);
    expect(((await crossed.json()) as { code: string }).code).toBe("invalid_code");
    expect(await sessions()).toBe(before);
    expect((await verifyCode(app, ann, a.code)).status).toBe(200);
  });

  it("a second use of a code, an unknown address, a wrong code and a voided code are one answer, byte for byte", async () => {
    const app = build();
    const ann = fresh("ann");
    const { code } = await request(app, ann);
    expect((await verifyCode(app, ann, code)).status).toBe(200);
    const used = await shape(await verifyCode(app, ann, code));
    const unknown = await shape(await verifyCode(app, fresh("nobody"), "123456"));
    const bob = fresh("bob");
    const b = await request(app, bob);
    const wrong = await shape(await verifyCode(app, bob, wrongCode(b.code)));
    await request(app, bob); // voids the first code
    const voided = await shape(await verifyCode(app, bob, b.code));
    for (const refused of [used, unknown, wrong, voided]) {
      expect(refused.status).toBe(400);
      expect(refused.cookies).toEqual([]);
      expect(refused.body).toBe(used.body);
      expect(refused.type).toBe(used.type);
      expect(refused.cache).toBe("no-store");
    }
    expect((JSON.parse(used.body) as { code: string }).code).toBe("invalid_code");
  });

  it("every 400 invalid_code is counted once for the alarm, and a success, a 429 or a 400 validation_failed is not (ADR-005b §8)", async () => {
    const app = build(4); // the per-IP bucket holds four tries an hour
    const counter = counters.get(app) as SignInCodeCounter;
    const ann = fresh("ann");
    const bob = fresh("bob"); // a second person, a second org
    const a = await request(app, ann);
    const b = await request(app, bob);
    expect(counter.count()).toBe(0);
    await awaitSafeWindow();
    expect((await verifyCode(app, ann, wrongCode(a.code))).status).toBe(400);
    expect((await verifyCode(app, fresh("nobody"), "123456")).status).toBe(400);
    expect(counter.count()).toBe(2);
    // The other person's right code signs in: not counted. A body that is not a code: not counted.
    expect((await verifyCode(app, bob, b.code)).status).toBe(200);
    expect((await verifyCode(app, bob, "12345")).status).toBe(400);
    expect(counter.count()).toBe(2);
    // The same code again is a refusal: counted. What the counter holds is a number, nothing else.
    expect((await verifyCode(app, bob, b.code)).status).toBe(400);
    expect(counter.count()).toBe(3);
    // The fifth try of the hour is refused by the bucket (a 429) before anything is compared: not counted.
    const limited = await verifyCode(app, ann, wrongCode(a.code));
    expect(limited.status).toBe(429);
    expect(counter.count()).toBe(3);
  });

  it("every refusal is one answer: expired, five wrong, ten wrong in a day, used, unknown, voided: the same status, body and the whole header set", async () => {
    const app = build();
    const full = async (res: Response) => ({
      status: res.status,
      body: await res.text(),
      // Every header but the ones that differ by request: the limit window and the date.
      headers: [...res.headers.entries()]
        .filter(([k]) => !/^(date|ratelimit|retry-after|levyrail-session)/i.test(k))
        .sort(([a], [b]) => a.localeCompare(b)),
      cookies: res.headers.getSetCookie(),
    });
    const answers: Awaited<ReturnType<typeof full>>[] = [];
    // unknown address
    answers.push(await full(await verifyCode(app, fresh("nobody"), "123456")));
    // used
    const ann = fresh("ann");
    const a = await request(app, ann);
    expect((await verifyCode(app, ann, a.code)).status).toBe(200);
    answers.push(await full(await verifyCode(app, ann, a.code)));
    // expired: the stored expiry moved into the past by the owner of the table
    const bob = fresh("bob");
    const b = await request(app, bob);
    await pgx.admin.execute(
      sql`update magic_link_tokens set created_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute' where email = ${bob}`,
    );
    answers.push(await full(await verifyCode(app, bob, b.code)));
    // five wrong codes void the code: the right one is then refused
    const cy = fresh("cy");
    const c = await request(app, cy);
    for (let i = 0; i < 5; i++) await verifyCode(app, cy, wrongCode(c.code));
    answers.push(await full(await verifyCode(app, cy, c.code)));
    // ten wrong codes of the day spent: a live right code is refused
    const dee = fresh("dee");
    await awaitSafeWindow();
    for (let round = 0; round < 2; round++) {
      const r = await request(app, dee);
      for (let i = 0; i < 5; i++) await verifyCode(app, dee, wrongCode(r.code));
    }
    const live = await request(app, dee);
    answers.push(await full(await verifyCode(app, dee, live.code)));
    expect(answers).toHaveLength(5);
    for (const refused of answers) {
      expect(refused.status).toBe(400);
      expect(refused.cookies).toEqual([]);
      expect(refused).toEqual(answers[0]);
    }
  });

  it("five wrong codes void the code, even the right one is then refused, and the link of the same token still works", async () => {
    const app = build();
    const ann = fresh("ann");
    const { code, token } = await request(app, ann);
    for (let i = 0; i < 5; i++)
      expect((await verifyCode(app, ann, wrongCode(code))).status).toBe(400);
    expect((await verifyCode(app, ann, code)).status).toBe(400);
    expect((await verifyLink(app, token)).status).toBe(200);
  });

  it("a code is dead once its link was used; a code does not consume a link nobody followed beyond its token", async () => {
    const app = build();
    const ann = fresh("ann");
    const one = await request(app, ann);
    expect((await verifyLink(app, one.token)).status).toBe(200);
    expect((await verifyCode(app, ann, one.code)).status).toBe(400);
    const bob = fresh("bob");
    const two = await request(app, bob);
    expect((await verifyCode(app, bob, two.code)).status).toBe(200);
    expect((await verifyLink(app, two.token)).status).toBe(400); // consumed with its code
  });

  it("a new request voids the earlier code and leaves the earlier link working", async () => {
    const app = build();
    const ann = fresh("ann");
    const first = await request(app, ann);
    let second = await request(app, ann);
    // Two draws of six digits are equal about once in a million: ask again rather than flake.
    while (second.code === first.code) second = await request(app, ann);
    expect((await verifyCode(app, ann, first.code)).status).toBe(400);
    expect((await verifyLink(app, first.token)).status).toBe(200);
    // The second token is its own: using the first link does not touch it.
    expect((await verifyCode(app, ann, second.code)).status).toBe(200);
  });

  it("ten wrong codes in a day spend that address' budget: a live right code is then refused, and another address is untouched", async () => {
    const app = build();
    const ann = fresh("ann");
    const bob = fresh("bob");
    await awaitSafeWindow();
    for (let round = 0; round < 2; round++) {
      const { code } = await request(app, ann);
      for (let i = 0; i < 5; i++)
        expect((await verifyCode(app, ann, wrongCode(code))).status).toBe(400);
    }
    const third = await request(app, ann);
    expect((await verifyCode(app, ann, third.code)).status).toBe(400); // budget spent, code is live
    const link = await verifyLink(app, third.token); // the link is the way in (ADR-005b §2.2)
    expect(link.status).toBe(200);
    // Bob's address has its own count: his right code works although ann's budget is spent.
    const b = await request(app, bob);
    expect((await verifyCode(app, bob, b.code)).status).toBe(200);
  });

  it("one address in four spellings is one person: they share the ten wrong codes, and the right code signs in under any spelling", async () => {
    const app = build();
    const ann = fresh("ann");
    const spellings = [
      ann,
      ann.toUpperCase(),
      `  ${ann}  `,
      `${ann[0]?.toUpperCase() ?? ""}${ann.slice(1)}`,
    ];
    // A right code under another spelling than the request's signs in (spelling is not identity).
    const solo = fresh("solo");
    const sent = await request(app, solo);
    expect((await verifyCode(app, solo.toUpperCase(), sent.code)).status).toBe(200);
    await awaitSafeWindow();
    for (let round = 0; round < 2; round++) {
      const { code } = await request(app, ann);
      for (let i = 0; i < 5; i++)
        expect((await verifyCode(app, spellings[i % 4] ?? ann, wrongCode(code))).status).toBe(400);
    }
    const third = await request(app, ann);
    for (const spelling of spellings)
      expect((await verifyCode(app, spelling, third.code)).status, spelling).toBe(400);
    expect((await verifyLink(app, third.token)).status).toBe(200);
  });

  it("eight truly concurrent correct calls: exactly one session", async () => {
    const app = build();
    const ann = fresh("race");
    const { code } = await request(app, ann);
    const before = await sessions();
    const results = await Promise.all(Array.from({ length: 8 }, () => verifyCode(app, ann, code)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 400, 400, 400, 400, 400, 400, 400]);
    expect(await sessions()).toBe(before + 1);
  });

  it("the body is strict: a tenant, a user or a credential is refused, and a code that is not six digits is a 400 validation_failed", async () => {
    const app = build();
    const ann = fresh("ann");
    const { code } = await request(app, ann);
    const bad: unknown[] = [
      { email: ann, code, org_id: "00000000-0000-4000-8000-000000000001" },
      { email: ann, code, user_id: "x" },
      { email: ann },
      { code },
      { email: ann, code: "12345" },
      { email: ann, code: "1234567" },
      { email: ann, code: "12 456" },
      { email: ann, code: 123456 },
      { email: "not an address", code },
      "[]",
      "not json",
    ];
    for (const body of bad) {
      const res = await post(app, "/v1/auth/sign-in-code/verify", body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("validation_failed");
    }
    const withKey = await post(
      app,
      "/v1/auth/sign-in-code/verify",
      { email: ann, code },
      { Authorization: "Bearer lr_live_x" },
    );
    expect(withKey.status).toBe(400);
    const wrongType = await app.request("/v1/auth/sign-in-code/verify", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ email: ann, code }),
    });
    expect(wrongType.status).toBe(400);
    // None of the refusals spent the code.
    expect((await verifyCode(app, ann, code)).status).toBe(200);
  });

  it("the link's verify and the code's verify count in one per-IP bucket: the fourth call of three is 429", async () => {
    const app = build(3);
    const ann = fresh("ann");
    const { code, token } = await request(app, ann);
    await awaitSafeWindow();
    expect((await verifyCode(app, ann, wrongCode(code))).status).toBe(400);
    expect((await verifyLink(app, "x".repeat(43))).status).toBe(400);
    expect((await verifyCode(app, fresh("nobody"), "123456")).status).toBe(400);
    const limited = await verifyCode(app, ann, code);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    const linkLimited = await verifyLink(app, token);
    expect(linkLimited.status).toBe(429);
  });

  it("the sign-in commits but the new session cannot be read: 503 that says to ask for a new e-mail, no cookie, the session is ended, the code is spent", async () => {
    // The first transaction of the tenant pool (the read of the new session) fails; the next ones
    // (the end of the session) work.
    let calls = 0;
    const flaky = new Proxy(pgx.app, {
      get(target, prop, receiver) {
        if (prop !== "transaction") return Reflect.get(target, prop, receiver) as unknown;
        return (...args: unknown[]) =>
          calls++ === 0
            ? Promise.reject(new Error("read failed"))
            : (target.transaction as (...a: unknown[]) => Promise<unknown>)(...args);
      },
    });
    const app = build(100, { db: flaky });
    const [ann, bob] = [fresh("ann"), fresh("bob")]; // a second person, a second org
    const a = await request(app, ann);
    const b = await request(app, bob);
    const liveSessions = async (): Promise<number> => {
      const r: unknown = await pgx.admin.execute(
        sql`select count(*)::int as n from sessions where revoked_at is null`,
      );
      return (r as { rows: { n: number }[] }).rows[0]?.n ?? -1;
    };
    const [liveBefore, allBefore] = [await liveSessions(), await sessions()];
    const res = await verifyCode(app, ann, a.code);
    expect(res.status).toBe(503);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(((await res.json()) as { title: string }).title).toBe(
      "Sign-in could not be completed; ask for a new e-mail",
    );
    // A session was made (one more row) and is ended: nobody holds its secret.
    expect(await sessions()).toBe(allBefore + 1);
    expect(await liveSessions()).toBe(liveBefore);
    // Ann's code is spent; Bob's is untouched and signs in on the next call.
    expect((await verifyCode(app, ann, a.code)).status).toBe(400);
    expect((await verifyCode(app, bob, b.code)).status).toBe(200);
  });

  it("a database failure whose detail holds the address, the HMAC and the secrets is a 503 that prints none of them; the code stays good", async () => {
    const app = build();
    const ann = fresh("ann");
    const { code } = await request(app, ann);
    await pgx.admin.execute(
      sql.raw(`create function leak_code() returns trigger language plpgsql as $$
      begin
        raise exception 'boom' using errcode = 'XX001',
          detail = format('ip_hmac %s secret_hash %s', new.ip_hmac, new.secret_hash);
      end $$`),
    );
    await pgx.admin.execute(
      sql.raw(
        "create trigger leak_code before insert on sessions for each row execute function leak_code()",
      ),
    );
    const mark = logged.length;
    try {
      const res = await verifyCode(app, ann, code);
      const out = `${await res.text()} ${[...res.headers.entries()].flat().join(" ")} ${logged.slice(mark).join(" ")}`;
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("5");
      expect(res.headers.getSetCookie()).toEqual([]);
      for (const secret of [ann, code, keyedHash(KEY, "email", ann), "secret_hash", "ip_hmac"])
        expect(out).not.toContain(secret);
      expect(logged.slice(mark)).toEqual(["sign-in code verify: database error XX001"]);
    } finally {
      await pgx.admin.execute(sql.raw("drop trigger leak_code on sessions"));
      await pgx.admin.execute(sql.raw("drop function leak_code()"));
    }
    expect((await verifyCode(app, ann, code)).status).toBe(200);
  });

  it("a locked account gets 403 account_locked and no cookie; the code is kept and works after the unlock", async () => {
    const app = build();
    const ann = fresh("ann");
    const first = await request(app, ann);
    const signed = await verifyCode(app, ann, first.code);
    expect(signed.status).toBe(200);
    const org = ((await signed.json()) as { org: { id: string } }).org.id;
    const accountRow: unknown = await pgx.admin.execute(
      sql`select coalesce(parent_org_id, id) as id from organizations where id = ${org}::uuid`,
    );
    const account = (accountRow as { rows: { id: string }[] }).rows[0]?.id ?? "";
    await pgx.admin.execute(
      sql`select org_id from lock_account(${account}::uuid, 'ops:test', 'test lock')`,
    );
    const second = await request(app, ann);
    const locked = await verifyCode(app, ann, second.code);
    expect(locked.status).toBe(403);
    expect(((await locked.json()) as { code: string }).code).toBe("account_locked");
    expect(locked.headers.getSetCookie()).toEqual([]);
    await pgx.admin.execute(
      sql`select org_id from unlock_account(${account}::uuid, 'ops:test', 'cleared')`,
    );
    expect((await verifyCode(app, ann, second.code)).status).toBe(200);
  });

  it("the sign-up throttle is a 429 with its headers and keeps the code; with sign-ups closed a new address is a 503 and a known one still signs in", async () => {
    // One new account a day per address of the client: the second new address is refused.
    const ip = "203.0.113.200";
    const tight = build(100, { signupsPerIpDay: 1, ip });
    const a = fresh("new");
    const b = fresh("new");
    const ca = await request(tight, a);
    const cb = await request(tight, b);
    await awaitSafeWindow();
    expect((await verifyCode(tight, a, ca.code)).status).toBe(200);
    const throttled = await verifyCode(tight, b, cb.code);
    expect(throttled.status).toBe(429);
    expect(((await throttled.json()) as { code: string }).code).toBe("rate_limited");
    expect(throttled.headers.get("RateLimit-Limit")).toBe("1");
    expect(throttled.headers.get("RateLimit-Remaining")).toBe("0");
    expect(Number(throttled.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(throttled.headers.getSetCookie()).toEqual([]);
    // The code was kept: the same address signs in once the limit allows it.
    const roomy = build(100, { signupsPerIpDay: 500, ip });
    expect((await verifyCode(roomy, b, cb.code)).status).toBe(200);
    // Sign-ups closed ("existing"): a new address is refused with the link's 503 and keeps its code.
    const closed = build(100, { signupsOpen: false });
    const fresh1 = fresh("late");
    const cf = await request(closed, fresh1);
    const refused = await verifyCode(closed, fresh1, cf.code);
    expect(refused.status).toBe(503);
    expect(refused.headers.get("Retry-After")).toBe("3600");
    expect(refused.headers.getSetCookie()).toEqual([]);
    // A known address (already signed in once) still signs in.
    const again = await request(closed, a);
    expect((await verifyCode(closed, a, again.code)).status).toBe(200);
    // And the refused new address can sign in when sign-ups open again.
    expect((await verifyCode(build(), fresh1, cf.code)).status).toBe(200);
  });

  it("no code digit and no address reaches a log line or the console, on a refusal and on a call that does log", async () => {
    const console_ = ["log", "info", "warn", "error", "debug"].map((m) =>
      vi.spyOn(console, m as "log").mockImplementation(() => undefined),
    );
    try {
      // The first transaction of the tenant pool fails (the read of the new session): a call that logs.
      let calls = 0;
      const flaky = new Proxy(pgx.app, {
        get(target, prop, receiver) {
          if (prop !== "transaction") return Reflect.get(target, prop, receiver) as unknown;
          return (...args: unknown[]) =>
            calls++ === 0
              ? Promise.reject(new Error("read failed"))
              : (target.transaction as (...a: unknown[]) => Promise<unknown>)(...args);
        },
      });
      const app = build(100, { db: flaky });
      const [ann, bob] = [fresh("ann"), fresh("bob")]; // two people, two orgs
      const a = await request(app, ann);
      const b = await request(app, bob);
      const mark = logged.length;
      expect((await verifyCode(app, ann, wrongCode(a.code))).status).toBe(400);
      expect((await verifyCode(app, ann, a.code)).status).toBe(503); // logs the failed read
      expect((await verifyCode(app, bob, b.code)).status).toBe(200);
      const lines = logged.slice(mark);
      expect(lines.length).toBeGreaterThanOrEqual(1);
      const everything = [
        ...lines,
        ...console_.flatMap((spy) => spy.mock.calls.map((c) => c.map(String).join(" "))),
      ].join("\n");
      for (const secret of [a.code, b.code, ann, bob]) expect(everything).not.toContain(secret);
    } finally {
      for (const spy of console_) spy.mockRestore();
    }
  });
});
