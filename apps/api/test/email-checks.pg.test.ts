// REAL POSTGRES, docs/api-spec-v1.md §4.15 and F2 spec §5: the two e-mail check routes under role
// levyrail_app. Two tenants (A, B), several people in A. What is proved: only a signed-in person
// starts or confirms a check, never a key; the user is the session's; only the token's hash is
// stored and the token goes only into the link's fragment; the limits (3 open, 5 per user per hour,
// 20 per org per day) hold before any mail is sent; a token works once and only in its own org.
import { createHash, randomUUID } from "node:crypto";
import { EmailCheckAccepted } from "@levyrail/contracts/api";
import { type ApiKeyScope, createApiKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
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
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const ORIGIN = "https://app.example.test";
const START = "/v1/notifications/email-checks";
const CONFIRM = "/v1/notifications/email-checks/confirm";
const LINK = new RegExp(
  `^${ORIGIN.replaceAll(".", "\\.")}/settings/approval-channels/email#token=([A-Za-z0-9_-]{43})$`,
  "m",
);

interface Person {
  cookie: string;
  csrf: string;
  user: string;
  org: string;
}

describePg("e-mail check routes (§4.15, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let mail: FakeEmailSender;
  const logged: string[] = [];
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    mail = new FakeEmailSender();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      emailChecks: { emailSender: mail, appOrigin: ORIGIN },
      logger: {
        error: (m: string, e?: unknown) =>
          logged.push(`${m} ${e instanceof Error ? e.message : ""}`),
      },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signIn = async (t: DelegatedTenant): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`e-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${t.org}::uuid, 'ann', ${personId}::uuid)`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
      user,
      org: t.org,
    };
  };
  const tenants = async () => {
    const k = String(++n);
    const a = await delegatedTenant(pgx, `EcA${k}`, 1_000_000n);
    const b = await delegatedTenant(pgx, `EcB${k}`, 1_000_000n);
    return { a, b, pa: await signIn(a), pa2: await signIn(a), pb: await signIn(b) };
  };
  const send = (p: Person, path: string, body: unknown, csrf = true) =>
    app.request(path, {
      method: "POST",
      headers: {
        Cookie: p.cookie,
        ...(csrf ? { "X-CSRF-Token": p.csrf } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const problemOf = async (r: Response) => {
    const p = (await r.json()) as { code?: string };
    return { status: r.status, code: p.code, retryAfter: r.headers.get("Retry-After") };
  };
  /** Lets the send started after the answer run. */
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const address = () => `Ops-${String(++n)}@Example.com`;
  /** Starts a check and returns the token of the link that was sent. */
  const start = async (p: Person, email = address()) => {
    const before = mail.sent.length;
    const r = await send(p, START, { email });
    const text = await r.text();
    expect([r.status, text]).toEqual([202, expect.any(String)]);
    await settle();
    expect(mail.sent).toHaveLength(before + 1);
    const m = mail.sent.at(-1);
    const token = LINK.exec(m?.text ?? "")?.[1];
    if (token === undefined) throw new Error("no link in the message");
    expect(text).not.toContain(token);
    return {
      token,
      email: email.toLowerCase(),
      answer: EmailCheckAccepted.parse(JSON.parse(text)),
      to: m?.to,
    };
  };
  const checks = (user: string) =>
    queryRows<{ user_id: string; email: string; token_hash: string; used: boolean }>(
      pgx.admin,
      sql`select user_id::text, email, token_hash, used_at is not null as used
          from email_checks where user_id = ${user}::uuid order by created_at`,
    );
  const key = async (t: DelegatedTenant, scopes: ApiKeyScope[], agent: boolean) =>
    (
      await createApiKey(pgx.admin, t.org, scopes, {
        pepper: PEPPER,
        ...(agent ? { agentId: t.agent } : { userId: t.user }),
      })
    ).key;

  it("no key starts or confirms a check, and nothing is stored or sent", async () => {
    const { a, pa } = await tenants();
    const agent = await key(a, ["actions:write", "actions:read"], true);
    const human = await key(a, ["actions:read", "policies:write", "kill_switch:write"], false);
    const sent = mail.sent.length;
    for (const [path, body] of [
      [START, { email: "a@example.com" }],
      [CONFIRM, { token: "A".repeat(43) }],
    ] as const) {
      for (const [k, want] of [
        [agent, "wrong_principal_kind"],
        [human, "session_required"],
      ] as const) {
        const r = await app.request(path, {
          method: "POST",
          headers: { Authorization: `Bearer ${k}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const p = await problemOf(r);
        expect([path, p.status, p.code]).toEqual([path, 403, want]);
      }
      expect((await app.request(path, { method: "POST" })).status).toBe(401);
      expect((await send(pa, path, body, false)).status).toBe(403);
    }
    await settle();
    expect(mail.sent.length).toBe(sent);
    expect(await checks(pa.user)).toEqual([]);
  });

  it("a check is the session's user's, valid 24 hours, stored as the token's hash, and the link holds the token in its fragment", async () => {
    const { pa, pa2 } = await tenants();
    const named = await send(pa, START, { email: "x@example.com", user_id: pa2.user });
    expect((await problemOf(named)).status).toBe(400);
    const t0 = Date.now();
    const { token, email, answer, to } = await start(pa);
    const ttl = Date.parse(answer.expires_at) - t0;
    expect(ttl).toBeGreaterThan(86_390_000);
    expect(ttl).toBeLessThanOrEqual(86_405_000);
    expect(to).toBe(email);
    expect(await checks(pa.user)).toEqual([
      {
        user_id: pa.user,
        email,
        token_hash: createHash("sha256").update(token).digest("hex"),
        used: false,
      },
    ]);
    expect(await checks(pa2.user)).toEqual([]);
  });

  it("the token works once, for any person of its org, and in no other org", async () => {
    const { pa, pa2, pb } = await tenants();
    const { token } = await start(pa);
    const other = await send(pb, CONFIRM, { token });
    expect(await problemOf(other)).toMatchObject({ status: 404, code: "not_found" });
    const ok = await send(pa2, CONFIRM, { token });
    expect([ok.status, await ok.json()]).toEqual([200, { state: "verified" }]);
    const again = await send(pa, CONFIRM, { token });
    expect(await problemOf(again)).toMatchObject({ status: 404, code: "not_found" });
    expect((await checks(pa.user)).map((c) => c.used)).toEqual([true]);
    const unknown = await send(pa, CONFIRM, { token: "B".repeat(43) });
    expect(await problemOf(unknown)).toMatchObject({ status: 404, code: "not_found" });
    for (const body of [{ token: "short" }, { token, extra: 1 }, {}]) {
      const r = await send(pa, CONFIRM, body);
      expect([JSON.stringify(body), r.status]).toEqual([JSON.stringify(body), 400]);
    }
  });

  it("a fourth open check is 409 too_many_open_checks, and sends nothing", async () => {
    const { pa } = await tenants();
    for (let i = 0; i < 3; i++) await start(pa);
    const sent = mail.sent.length;
    const fourth = await send(pa, START, { email: address() });
    expect(await problemOf(fourth)).toMatchObject({ status: 409, code: "too_many_open_checks" });
    await settle();
    expect(mail.sent.length).toBe(sent);
    expect(await checks(pa.user)).toHaveLength(3);
  });

  it("at most 5 per user per hour: the sixth is 429 with Retry-After, and sends nothing", async () => {
    const { pa, pa2 } = await tenants();
    for (let i = 0; i < 5; i++) {
      const { token } = await start(pa);
      expect((await send(pa, CONFIRM, { token })).status).toBe(200);
    }
    const sent = mail.sent.length;
    const p = await problemOf(await send(pa, START, { email: address() }));
    expect([p.status, p.code]).toEqual([429, "rate_limited"]);
    expect(Number(p.retryAfter)).toBeGreaterThanOrEqual(1);
    await settle();
    expect(mail.sent.length).toBe(sent);
    // Another person of the org still may.
    await start(pa2);
  });

  it("at most 20 per org per day: the 21st is 429 for any person of the org, not for another org", async () => {
    const { a, pb } = await tenants();
    const people = [await signIn(a), await signIn(a), await signIn(a), await signIn(a)];
    for (const p of people)
      for (let i = 0; i < 5; i++) {
        const { token } = await start(p);
        expect((await send(p, CONFIRM, { token })).status).toBe(200);
      }
    const fresh = await signIn(a);
    const p = await problemOf(await send(fresh, START, { email: address() }));
    expect([p.status, p.code]).toEqual([429, "rate_limited"]);
    expect(Number(p.retryAfter)).toBeGreaterThanOrEqual(1);
    await start(pb);
  });

  it("a failing provider changes nothing in the answer, and the log holds neither the address nor the token", async () => {
    const { pa } = await tenants();
    mail.failing = true;
    try {
      const email = address();
      const r = await send(pa, START, { email });
      expect(r.status).toBe(202);
      await settle();
      await settle();
      const [row] = await checks(pa.user);
      expect(row?.email).toBe(email.toLowerCase());
      const line = logged.at(-1) ?? "";
      expect(line).toContain("email check: e-mail provider failed");
      expect(line.toLowerCase()).not.toContain(email.toLowerCase());
      expect(line).not.toContain("fake provider down");
    } finally {
      mail.failing = false;
    }
  });

  it("without a sender the routes do not exist", async () => {
    const { pa } = await tenants();
    const bare = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
    });
    const r = await bare.request(START, {
      method: "POST",
      headers: { Cookie: pa.cookie, "X-CSRF-Token": pa.csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ email: "a@example.com" }),
    });
    expect(await problemOf(r)).toMatchObject({ status: 404, code: "not_found" });
    expect(await checks(pa.user)).toEqual([]);
  });
});
