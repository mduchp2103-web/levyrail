// REAL POSTGRES, ADR-034 §3.2 ("The client's address"; docs/api-spec-v1.md §6.6j):
// `PUT /v1/client-org/confirmation-email` and `POST /v1/client-org/confirmation-email/check`. Two agencies,
// a client org each (two sites each). What is proved: the org and the person are the session's; the person
// is decided before the body and before any limit counts; the code is e-mailed once, after the commit, and
// stored only as its HMAC; the 5 mails per org and 3 per address an hour; a wrong, an expired and an
// exhausted code are one body, and parallel guesses cannot exceed the five attempts; the code is in no log
// line, no answer and no stored row.
import { randomUUID } from "node:crypto";
import { ConfirmationEmailV1 } from "@levyrail/contracts/api";
import { cmsSites, createApiKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { confirmationWorld } from "../../../packages/db/test/confirmation-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { FakeEmailSender } from "../src/auth/email-sender.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { confirmationCodeHmac } from "../src/confirmation-email/code.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";
import { awaitSafeWindow } from "./auth/window-guard.js";

const SECRET = "s".repeat(40);
const PUT = "/v1/client-org/confirmation-email";
const CHECK = "/v1/client-org/confirmation-email/check";

interface Person {
  cookie: string;
  csrf: string;
}

describePg("the client's confirmation address (ADR-034 §3.2, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  const mail = new FakeEmailSender();
  const logs: string[] = [];
  /** Every call of the sender, failed or not: a send that is tried again shows here. */
  let tries = 0;
  /** The stored code HMAC seen by each send, at the moment of the call. */
  let atSend: (string | null)[] = [];
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Ad");
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      confirmationEmail: {
        emailSender: {
          send: async (m) => {
            tries += 1;
            // What the database holds at the moment the mail leaves: the row must be committed already.
            atSend.push(
              (
                await queryRows<{ hmac: string | null }>(
                  pgx.admin,
                  sql`select code_hmac as hmac from client_confirmation_emails where email = ${m.to}`,
                )
              )[0]?.hmac ?? null,
            );
            // A provider error that quotes the whole message, as a careless one would.
            if (mail.failing) throw new Error(`provider refused ${m.to}: ${m.text}`);
            return mail.send(m);
          },
        },
      },
      logger: {
        error: (m, e) => {
          logs.push(`${m} ${e instanceof Error ? e.message : ""}`);
        },
      },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    // `rate_limit_hit` cuts its hour at the full hour: a case that counts to 3 or 5 must not straddle it.
    const left = 3_600_000 - (Date.now() % 3_600_000);
    if (left < 20_000) await new Promise((r) => setTimeout(r, left + 500));
    mail.sent.length = 0;
    mail.failing = false;
    logs.length = 0;
    tries = 0;
    atSend = [];
  }, 40_000);

  const signIn = async (org: string, user: string): Promise<Person> => {
    const [personId, id] = [await w.personOf(user), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
    };
  };
  /** Two agencies, a client each with two sites; the agency's admin of each, signed in. */
  const world = async () => {
    const [A, B] = await w.clients();
    for (const c of [A, B])
      await pgx.admin.insert(cmsSites).values({
        orgId: c.org,
        kind: "wordpress",
        baseUrl: `https://ad-${String(++n)}-2.example`,
        credentialRef: "WP_DEMO",
      });
    const [a, b] = [await w.agent(A, "admin"), await w.agent(B, "admin")];
    return { A, B, a, b, pa: await signIn(A.org, a), pb: await signIn(B.org, b) };
  };
  const send = (
    path: string,
    method: "PUT" | "POST",
    p: Person | null,
    body?: unknown,
    csrf = true,
  ) =>
    app.request(path, {
      method,
      headers: {
        ...(p === null ? {} : { Cookie: p.cookie }),
        ...(p !== null && csrf ? { "X-CSRF-Token": p.csrf } : {}),
        "Content-Type": "application/json",
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
  const put = (p: Person | null, email: unknown, csrf = true) =>
    send(PUT, "PUT", p, { email }, csrf);
  const check = (p: Person | null, code: unknown) => send(CHECK, "POST", p, { code });
  const problem = async (r: Response) => {
    const body = (await r.json()) as Record<string, unknown>;
    delete body["instance"];
    return body;
  };
  /** The code in the last mail sent. */
  const lastCode = (): string => {
    const m = mail.sent.at(-1);
    const found = /The code is (\d{6})\./.exec(m?.text ?? "");
    if (found?.[1] === undefined) throw new Error("no code was mailed");
    return found[1];
  };
  const row = async (org: string) =>
    (
      await queryRows<{
        email: string;
        checked: boolean;
        hmac: string | null;
        attempts: number;
      }>(
        pgx.admin,
        sql`select email, checked_at is not null as checked, code_hmac as hmac, code_attempts as attempts
              from client_confirmation_emails where org_id = ${org}::uuid`,
      )
    )[0];
  const buckets = async (like: string) =>
    Number(
      (
        await queryRows<{ n: string }>(
          pgx.admin,
          sql`select coalesce(sum(count), 0)::text as n from rate_limit_buckets where bucket like ${like}`,
        )
      )[0]?.n,
    );

  it("an agency admin sets the address, gets one code by mail stored only as its HMAC, and checks it", async () => {
    const { A, B, pa } = await world();
    const res = await put(pa, "  Client.One+Tag@Example.TEST ");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const text = await res.text();
    expect(ConfirmationEmailV1.parse(JSON.parse(text))).toEqual({
      email: "client.one+tag@example.test",
      status: "unchecked",
    });
    // one mail, to the normalised address, six digits, no org, agency, person or link
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]?.to).toBe("client.one+tag@example.test");
    const code = lastCode();
    expect(mail.sent[0]?.text).not.toMatch(/https?:|[0-9a-f]{8}-[0-9a-f]{4}-/i);
    // stored as the HMAC of the org and the code, recomputed here; never the digits
    const stored = await row(A.org);
    // the row was committed before the mail left: the send saw the same HMAC
    expect(atSend).toEqual([confirmationCodeHmac(SECRET, A.org, code)]);
    expect(stored).toMatchObject({
      email: "client.one+tag@example.test",
      checked: false,
      hmac: confirmationCodeHmac(SECRET, A.org, code),
      attempts: 0,
    });
    // the code is in no answer and no log line
    expect(text).not.toContain(code);
    expect(logs.join("\n")).not.toContain(code);
    expect(await row(B.org)).toBeUndefined();

    // a wrong code, then the right one
    const wrong = await check(pa, code === "000000" ? "000001" : "000000");
    expect(wrong.status).toBe(409);
    expect((await problem(wrong)).code).toBe("code_invalid");
    expect((await row(A.org))?.attempts).toBe(1);
    const ok = await check(pa, code);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("no-store");
    expect(ConfirmationEmailV1.parse(await ok.json())).toEqual({
      email: "client.one+tag@example.test",
      status: "checked",
    });
    expect(await row(A.org)).toMatchObject({ checked: true, hmac: null });
    // the same address again while checked: nothing is sent, nothing changes
    mail.sent.length = 0;
    const again = await put(pa, "client.one+tag@example.test");
    expect(ConfirmationEmailV1.parse(await again.json())).toEqual({
      email: "client.one+tag@example.test",
      status: "checked",
    });
    expect(mail.sent).toEqual([]);
    expect(await row(A.org)).toMatchObject({ checked: true, hmac: null });
    // the stored rows hold no digit of the code
    const stored2 = JSON.stringify(
      await queryRows(
        pgx.admin,
        sql`select * from confirmation_events where org_id = ${A.org}::uuid`,
      ),
    );
    expect(stored2).not.toMatch(new RegExp(`\\b${code}\\b`));
  });

  it("the other agency's client has its own address; neither changes the other", async () => {
    const { A, B, pa, pb } = await world();
    await put(pa, "a@example.test");
    const codeA = lastCode();
    await put(pb, "b@example.test");
    const codeB = lastCode();
    expect((await row(A.org))?.email).toBe("a@example.test");
    expect((await row(B.org))?.email).toBe("b@example.test");
    // a code of the other org is no code of this one, even when the digits are right
    expect((await row(A.org))?.hmac).not.toBe(confirmationCodeHmac(SECRET, B.org, codeA));
    const cross = await check(
      pa,
      codeB === codeA ? (codeA === "999999" ? "000000" : "999999") : codeB,
    );
    expect(cross.status).toBe(409);
    expect((await row(B.org))?.checked).toBe(false);
    expect((await check(pb, codeB)).status).toBe(200);
    expect((await row(A.org))?.checked).toBe(false);
  });

  it("the person is decided before the body and before any limit counts", async () => {
    const { A, pa } = await world();
    const staff = await signIn(A.org, await w.person(A, "admin")); // a row in the client org, none in the account org
    const approver = await signIn(A.org, await w.agent(A, "approver"));
    const viewer = await signIn(A.org, await w.agent(A, "viewer"));
    const addressBefore = await buckets("confirm_code_addr:%");
    for (const [who, code, required] of [
      [staff, "not_agency_member", undefined],
      [approver, "insufficient_role", "admin"],
      [viewer, "insufficient_role", "admin"],
    ] as const) {
      for (const [res, bodied] of [
        [await put(who, "x@example.test"), "put"],
        [await put(who, 42), "put, bad body"],
        [await check(who, "123456"), "check"],
        [await check(who, "abc"), "check, bad body"],
      ] as const) {
        expect(res.status, `${code} ${bodied}`).toBe(403);
        const body = await problem(res);
        expect(body.code, bodied).toBe(code);
        if (required === undefined) expect(body).not.toHaveProperty("required_role");
        else expect(body.required_role).toBe(required);
      }
    }
    // nothing was stored, sent or counted by a refused person
    expect(await row(A.org)).toBeUndefined();
    expect(mail.sent).toEqual([]);
    expect(await buckets(`confirm_code_org:${A.org}`)).toBe(0);
    expect(await buckets("confirm_code_addr:%")).toBe(addressBefore);
    // the agency admin is not refused, and counts once in each bucket
    expect((await put(pa, "x@example.test")).status).toBe(200);
    expect(await buckets(`confirm_code_org:${A.org}`)).toBe(1);
    expect(await buckets("confirm_code_addr:%")).toBe(addressBefore + 1);
  });

  it("5 code mails per client org an hour and 3 per address across orgs; a PUT that ends unchanged counts", async () => {
    const { A, B, pa, pb } = await world();
    // the address: the same one three times from A (each unchecked: a new code), the fourth is 429 for A and for B
    for (let i = 0; i < 3; i++) expect((await put(pa, "shared@example.test")).status).toBe(200);
    expect(mail.sent).toHaveLength(3);
    const fourth = await put(pa, "shared@example.test");
    expect(fourth.status).toBe(429);
    expect((await problem(fourth)).code).toBe("rate_limited");
    expect(Number(fourth.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(Number(fourth.headers.get("Retry-After"))).toBeLessThanOrEqual(3600);
    const other = await put(pb, "shared@example.test");
    expect(other.status).toBe(429);
    expect(mail.sent).toHaveLength(3);
    expect(await row(B.org)).toBeUndefined();
    // another address is another bucket, but the org's bucket counts attempts (the refused fourth was
    // one): the fifth is the second address, the sixth is 429 and sends nothing
    expect((await put(pa, "second@example.test")).status).toBe(200);
    expect(mail.sent).toHaveLength(4);
    const sixth = await put(pa, "third@example.test");
    expect(sixth.status).toBe(429);
    expect((await problem(sixth)).code).toBe("rate_limited");
    expect(mail.sent).toHaveLength(4);
    expect(await row(A.org)).toMatchObject({ email: "second@example.test", checked: false });
    // B is its own org: its own address is not limited by A's
    expect((await put(pb, "b-own@example.test")).status).toBe(200);
    expect(mail.sent).toHaveLength(5);

    // unchanged counts: check B's address, then the same PUT again moves the org's bucket by one
    await check(pb, lastCode());
    const before = await buckets(`confirm_code_org:${B.org}`);
    expect((await put(pb, "b-own@example.test")).status).toBe(200);
    expect(await buckets(`confirm_code_org:${B.org}`)).toBe(before + 1);
    expect(mail.sent).toHaveLength(5);
  });

  it("a wrong, an expired and an exhausted code are one body; parallel guesses cannot exceed five attempts", async () => {
    const { A, pa } = await world();
    await put(pa, "guess@example.test");
    const code = lastCode();
    const wrong = (i: number) => String((Number(code) + 1 + i) % 1_000_000).padStart(6, "0");
    // ten wrong guesses at once
    const results = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => check(pa, wrong(i))),
    );
    const bodies = await Promise.all(results.map((r) => problem(r)));
    for (const r of results) expect(r.status).toBe(409);
    for (const b of bodies) expect(b).toEqual(bodies[0]);
    expect(bodies[0]?.code).toBe("code_invalid");
    expect((await row(A.org))?.attempts).toBe(5);
    // exhausted: even the right code is refused, with the same body
    const exhausted = await check(pa, code);
    expect(exhausted.status).toBe(409);
    expect(await problem(exhausted)).toEqual(bodies[0]);
    expect((await row(A.org))?.checked).toBe(false);
    // a new PUT of the same unchecked address sends a new code and starts the attempts again
    mail.sent.length = 0;
    await put(pa, "guess@example.test");
    const fresh = lastCode();
    expect((await row(A.org))?.attempts).toBe(0);
    // expired: the right code after 30 minutes is the same body again
    await w.raw(sql`update client_confirmation_emails
                       set set_at = set_at - interval '2 hours', code_expires_at = code_expires_at - interval '2 hours'
                     where org_id = ${A.org}::uuid`);
    const expired = await check(pa, fresh);
    expect(expired.status).toBe(409);
    expect(await problem(expired)).toEqual(bodies[0]);
    expect((await row(A.org))?.checked).toBe(false);
  });

  it("a mail that fails is not sent again: the same 200, one try, and a new PUT replaces the unseen code", async () => {
    const { A, pa } = await world();
    mail.failing = true;
    const res = await put(pa, "down@example.test");
    expect(res.status).toBe(200);
    expect(ConfirmationEmailV1.parse(await res.json()).status).toBe("unchecked");
    expect(mail.sent).toEqual([]);
    expect(tries).toBe(1);
    expect(logs.some((l) => l.includes("code e-mail not sent"))).toBe(true);
    const lost = (await row(A.org))?.hmac;
    expect(lost).toMatch(/^[0-9a-f]{64}$/);
    // nothing retries it
    await new Promise((r) => setTimeout(r, 50));
    expect(mail.sent).toEqual([]);
    expect(tries).toBe(1);
    mail.failing = false;
    expect((await put(pa, "down@example.test")).status).toBe(200);
    expect(mail.sent).toHaveLength(1);
    expect((await row(A.org))?.hmac).not.toBe(lost);
    expect((await check(pa, lastCode())).status).toBe(200);
    // the provider's error quoted the mail: no log line holds the code, the text or the address
    expect(logs.length).toBeGreaterThan(0);
    for (const l of logs) {
      expect(l).not.toMatch(/\b\d{6}\b/);
      expect(l).not.toContain("down@example.test");
      expect(l).not.toContain("confirmation requests");
    }
  });

  it("with no sender configured the routes exist, the PUT is 503 and stores nothing", async () => {
    const { A, pa } = await world();
    const bare = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
    });
    const res = await bare.request(PUT, {
      method: "PUT",
      headers: { Cookie: pa.cookie, "X-CSRF-Token": pa.csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ email: "x@example.test" }),
    });
    expect(res.status).toBe(503);
    expect((await problem(res)).code).toBe("service_unavailable");
    expect(await row(A.org)).toBeUndefined();
    // a person who may not is told so first, and a stranger gets the 401 of any session route
    const staff = await signIn(A.org, await w.person(A, "admin"));
    const viewer = await signIn(A.org, await w.agent(A, "viewer"));
    for (const [who, code] of [
      [staff, "not_agency_member"],
      [viewer, "insufficient_role"],
    ] as const) {
      const refused = await bare.request(PUT, {
        method: "PUT",
        headers: {
          Cookie: who.cookie,
          "X-CSRF-Token": who.csrf,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email: "x@example.test" }),
      });
      expect(refused.status).toBe(403);
      expect((await problem(refused)).code).toBe(code);
    }
    expect((await bare.request(PUT, { method: "PUT" })).status).toBe(401);
  });

  it("when the counter cannot be written the PUT is 503: nothing is stored or sent", async () => {
    const { A, pa } = await world();
    await pgx.admin.execute(
      sql`revoke execute on function rate_limit_hit(text, integer, integer) from levyrail_app`,
    );
    try {
      const res = await put(pa, "closed@example.test");
      expect(res.status).toBe(503);
      expect((await problem(res)).code).toBe("service_unavailable");
    } finally {
      await pgx.admin.execute(
        sql`grant execute on function rate_limit_hit(text, integer, integer) to levyrail_app`,
      );
    }
    expect(await row(A.org)).toBeUndefined();
    expect(mail.sent).toEqual([]);
    expect(tries).toBe(0);
    expect((await put(pa, "closed@example.test")).status).toBe(200);
  });

  it("the per-session limit comes before the role on both routes: a viewer is 403 twice, then 429", async () => {
    const { A } = await world();
    const limited = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      confirmationEmail: { emailSender: mail },
      rateLimit: {
        keyPerMinute: 2,
        ipHashKey: "k".repeat(40),
        socketAddress: () => "203.0.113.5",
      },
    });
    for (const [path, method, body] of [
      [PUT, "PUT", { email: "x@example.test" }],
      [CHECK, "POST", { code: "123456" }],
    ] as const) {
      const viewer = await signIn(A.org, await w.agent(A, "viewer"));
      // a minute's window is cut at the full minute: do not straddle it
      await awaitSafeWindow();
      const go = () =>
        limited.request(path, {
          method,
          headers: {
            Cookie: viewer.cookie,
            "X-CSRF-Token": viewer.csrf,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
      expect((await go()).status, path).toBe(403);
      expect((await go()).status, path).toBe(403);
      const third = await go();
      expect(third.status, path).toBe(429);
      expect((await problem(third)).code, path).toBe("rate_limited");
    }
    expect(await row(A.org)).toBeUndefined();
  });

  it("a lock that is not free in time is 503 with Retry-After 1 on both routes, and nothing is stored or sent", async () => {
    const { A, pa } = await world();
    // The app's transactions give up on a lock after 200 ms (the production setting is the database's).
    const quick = (f: unknown, c?: unknown) =>
      (
        pgx.app as unknown as { transaction: (f: unknown, c?: unknown) => Promise<unknown> }
      ).transaction(async (tx: { execute: (q: unknown) => Promise<unknown> }) => {
        await tx.execute(sql`set local lock_timeout = '200ms'`);
        return (f as (t: unknown) => Promise<unknown>)(tx);
      }, c);
    const blocked = createApp({
      db: new Proxy(pgx.app, {
        get: (target, prop, receiver) =>
          prop === "transaction" ? quick : (Reflect.get(target, prop, receiver) as unknown),
      }),
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      confirmationEmail: { emailSender: mail },
    });
    const responses: Response[] = [];
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`confirmation_org:${A.org}`}, 0))`,
      );
      for (const [path, method, body] of [
        [PUT, "PUT", { email: "locked@example.test" }],
        [CHECK, "POST", { code: "123456" }],
      ] as const)
        responses.push(
          await blocked.request(path, {
            method,
            headers: {
              Cookie: pa.cookie,
              "X-CSRF-Token": pa.csrf,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
          }),
        );
    });
    for (const res of responses) {
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("1");
    }
    expect(await row(A.org)).toBeUndefined();
    expect(mail.sent).toEqual([]);
    // once the lock is free the same PUT goes through
    expect((await put(pa, "locked@example.test")).status).toBe(200);
  });

  it("refuses every other credential, a missing CSRF header and a bad body, and stores nothing", async () => {
    const { A, pa } = await world();
    const addressBefore = await buckets("confirm_code_addr:%");
    expect((await put(null, "x@example.test")).status).toBe(401);
    expect((await check(null, "123456")).status).toBe(401);
    const noCsrf = await put(pa, "x@example.test", false);
    expect(noCsrf.status).toBe(403);
    expect((await problem(noCsrf)).code).toBe("csrf_failed");
    const checkNoCsrf = await send(CHECK, "POST", pa, { code: "123456" }, false);
    expect(checkNoCsrf.status).toBe(403);
    expect((await problem(checkNoCsrf)).code).toBe("csrf_failed");
    const key = (
      await createApiKey(pgx.admin, A.org, ["actions:write", "receipts:read"], {
        pepper: PEPPER,
        agentId: A.agent,
      })
    ).key;
    const byKey = await app.request(PUT, {
      method: "PUT",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: "x@example.test" }),
    });
    expect(byKey.status).toBe(403);
    expect((await problem(byKey)).code).toBe("wrong_principal_kind");
    for (const body of [
      {},
      { email: 42 },
      { email: "not an address" },
      { email: "x@example.test", org_id: A.org },
      { email: "x@example.test", code: "123456" },
      { email: "é@example.test" },
      { email: "a<victim@example.test>" },
      { email: "a@example.test,b@example.test" },
      { email: '"a"@example.test' },
      { email: "a(b)@example.test" },
      { email: "a;b@example.test" },
      { email: `${"a".repeat(250)}@x.test` },
      "[]",
      "not json",
    ]) {
      const res = await send(PUT, "PUT", pa, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await problem(res)).code).toBe("validation_failed");
    }
    for (const body of [
      {},
      { code: "12345" },
      { code: "1234567" },
      { code: 123456 },
      { code: "123456", x: 1 },
      "[]",
    ]) {
      const res = await send(CHECK, "POST", pa, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await row(A.org)).toBeUndefined();
    expect(mail.sent).toEqual([]);
    // a refused body counts nothing: the limits come after it
    expect(await buckets(`confirm_code_org:${A.org}`)).toBe(0);
    expect(await buckets("confirm_code_addr:%")).toBe(addressBefore);
    // a check with no address set is the one answer of an invalid code
    const none = await check(pa, "123456");
    expect(none.status).toBe(409);
    expect((await problem(none)).code).toBe("code_invalid");
  });
});
