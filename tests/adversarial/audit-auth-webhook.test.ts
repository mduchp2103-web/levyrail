// Adversarial (C4 audit #771): three auth edges, red until fixed where noted.
// 1. The role gate (spec LEV-005 §1.3) closes /v1/* and /public/* while the database login is
//    unchecked, but the Telegram webhook (POST /internal/chat/telegram) writes approval decisions
//    too: a press must not decide anything while the gate is closed. Two tenants, real PostgreSQL.
// 2. Pattern 26 (docs/escapes/mau-26-so-sanh-thoi-gian-nan.md): an ID token check with an
//    unreadable clock (NaN) must fail closed, never accept an expired token.
// 3. LRS03 (identity_conflict) at magic-link verify, forced with real rows (a second subject of
//    one provider) in two accounts: a final 400 invalid_token, never a retryable 503, nothing written.
import { createSign, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { ChatIdentityList, ChatLink, ProposeGenericActionResponse } from "@levyrail/contracts/api";
import { createMagicLink } from "@levyrail/db";
import { describe, expect, it } from "vitest";
import { FakeEmailSender } from "../../apps/api/src/auth/email-sender.js";
import { fakeHumanCheck } from "../../apps/api/src/auth/human-check.js";
import { keyedHash, newToken, tokenHash } from "../../apps/api/src/auth/identity.js";
import { OAUTH_COOKIE } from "../../apps/api/src/auth/oauth-login.js";
import { createApp } from "../../apps/api/src/index.js";
import { freshPostgres } from "../../packages/db/test/pg.js";
import { PRESS_ANSWERS, telegramCallbackData } from "../../packages/notify/src/index.js";
import { OAuthError, sha256Hex, verifyIdToken } from "../../packages/oauth-core/src/index.js";
import { useApiFixture } from "../critical/api-fixture.js";
import { agentKey, delegatedWorld, type Side } from "../critical/delegated.js";
import { describePg } from "./fixture.js";
import { auditSessionSecret, personSession } from "./person-session-fixture.js";

const webhookSecret = "audit-auth-webhook-fixture";
const accounts = { A: 201001, B: 202001 } as const;
const tg = (side: Side) => ({ id: accounts[side], is_bot: false, first_name: side });

describePg("the role gate also closes the Telegram webhook (real PostgreSQL)", () => {
  const fixture = useApiFixture();

  it("while the database login is unchecked, a press of a live prompt decides nothing", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const people = { A: await personSession(f.pg, f.A.org), B: await personSession(f.pg, f.B.org) };
    const deps = (open: boolean) =>
      createApp({
        db: f.pg.app,
        apiKey: { pepper: "fixture-pepper".repeat(3) },
        session: { sessionSecret: auditSessionSecret },
        chat: { codeKey: new Uint8Array(32).fill(12) },
        telegram: { webhookSecret },
        roleGate: () => open,
      });
    const openApp = deps(true);
    const closedApp = deps(false);
    const call = (side: Side, path: string, method = "GET", body?: unknown) =>
      openApp.request(path, {
        method,
        headers: { ...people[side].headers, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const webhook = (app: typeof openApp, payload: unknown) =>
      app.request("/internal/chat/telegram", {
        method: "POST",
        headers: {
          "X-Telegram-Bot-Api-Secret-Token": webhookSecret,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
    // Set up both tenants with the gate open: a confirmed identity, a ceiling, a button prompt.
    const prompts: Record<Side, { action: string; prompt: string }> = {} as never;
    for (const side of ["A", "B"] as const) {
      const link = await call(side, "/v1/chat/links", "POST", { provider: "telegram" });
      expect(link.status).toBe(201);
      const code = ChatLink.parse(await link.json()).code;
      const chat = { id: accounts[side], type: "private" };
      expect(
        (await webhook(openApp, { message: { from: tg(side), chat, text: `/start ${code}` } }))
          .status,
      ).toBe(200);
      const list = await call(side, "/v1/chat/identities");
      const [identity] = ChatIdentityList.parse(await list.json()).identities;
      if (!identity) throw new Error("Missing Telegram identity");
      expect((await call(side, `/v1/chat/identities/${identity.id}/confirm`, "POST")).status).toBe(
        200,
      );
      const settings = await call(side, "/v1/notifications/settings", "PUT", {
        chat_enabled: true,
        chat_ceiling: { amount_micros: "0", currency: "USD" },
        destinations: [],
      });
      expect(settings.status).toBe(200);
      const proposed = await openApp.request("/v1/actions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentKey(f, side)}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `"gate-${side}"`,
        },
        body: JSON.stringify({
          type: "http.request",
          payload: { method: "POST", url: "https://fixture.example.test/o", summary: "order" },
          estimate: { amount_micros: "0", currency: "USD" },
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      });
      expect(proposed.status).toBe(201);
      const action = ProposeGenericActionResponse.parse(await proposed.json()).action_id;
      const { rows } = await f.pg.adminPool.query<{ id: string }>(
        "select id from approval_prompts where org_id = $1 and action_id = $2 and with_buttons",
        [f[side].org, action],
      );
      if (rows.length !== 1 || !rows[0]) throw new Error("Expected one button prompt");
      prompts[side] = { action, prompt: rows[0].id };
    }
    // Control: the gate is closed for /v1.
    const v1 = await closedApp.request("/v1/chat/identities", { headers: people.A.headers });
    expect(v1.status).toBe(503);
    // The webhook must be closed too: no 200 answer, no approval written for A or B.
    for (const side of ["A", "B"] as const) {
      const press = await webhook(closedApp, {
        callback_query: {
          id: `gate-${side}`,
          from: tg(side),
          message: { chat: { id: accounts[side], type: "private" } },
          data: telegramCallbackData("approve", prompts[side].prompt),
        },
      });
      expect(press.status).toBe(503);
    }
    const { rows } = await f.pg.adminPool.query(
      "select org_id from approvals where action_id = any($1::uuid[])",
      [[prompts.A.action, prompts.B.action]],
    );
    expect(rows).toEqual([]);
    // Once the gate opens, the same prompt still works: the refusal consumed nothing.
    const later = await webhook(openApp, {
      callback_query: {
        id: "gate-open",
        from: tg("A"),
        message: { chat: { id: accounts.A, type: "private" } },
        data: telegramCallbackData("approve", prompts.A.prompt),
      },
    });
    expect(await later.json()).toMatchObject({ text: PRESS_ANSWERS.approved });
  });
});

describe("ID token check with an unreadable clock (pattern 26)", () => {
  it("an expired token is refused when now is NaN, never accepted", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig", alg: "RS256" };
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const t = Math.floor(Date.parse("2026-12-07T12:00:00Z") / 1000);
    const input = `${enc({ alg: "RS256", typ: "JWT", kid: "k1" })}.${enc({
      iss: "https://accounts.google.com",
      aud: "client-1",
      sub: "1090000000000000001",
      nonce: "n-1",
      iat: t - 7200,
      exp: t - 3600,
    })}`;
    const token = `${input}.${createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url")}`;
    const check = (now: Date) => () =>
      verifyIdToken(token, {
        issuers: ["https://accounts.google.com"],
        audience: "client-1",
        nonce: "n-1",
        jwks: { keys: [jwk] },
        now,
      });
    // Control: with a real clock the token is expired.
    expect(check(new Date(t * 1000))).toThrow(OAuthError);
    expect(check(new Date(Number.NaN))).toThrow(OAuthError);
  });
});

describePg("identity_conflict (LRS03) at magic-link verify is final (real PostgreSQL)", () => {
  it("a second subject of a provider answers 400 invalid_token with no Retry-After and write nothing", async () => {
    const pgx = await freshPostgres();
    try {
      const KEY = "k".repeat(32);
      const app = createApp({
        db: pgx.app,
        apiKey: { pepper: "adversarial-pepper".repeat(3) },
        session: { sessionSecret: "s".repeat(40) },
        auth: {
          authDb: pgx.admin,
          limitDb: pgx.app,
          humanCheck: fakeHumanCheck(),
          emailSender: new FakeEmailSender(),
          ipHashKey: KEY,
          appOrigin: "https://app.example.com",
          verify: { signupsPerIpDay: 50, freeBudgetMicros: 5_000_000n },
          socketAddress: () => "203.0.113.9",
        },
      });
      const q = async <T>(text: string, values: unknown[] = []) =>
        (await pgx.adminPool.query(text, values)).rows as T[];
      const verify = (token: string, cookie?: string) =>
        app.request("/v1/auth/magic-link/verify", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(cookie === undefined ? {} : { Cookie: `${OAUTH_COOKIE}=${cookie}` }),
          },
          body: JSON.stringify({ token }),
        });
      const person = async (email: string) => {
        const token = newToken();
        const hash = tokenHash(token);
        if (hash === null) throw new Error("no hash");
        const ip = keyedHash(KEY, "ip", "198.51.100.1");
        expect(
          await createMagicLink(pgx.admin, {
            email,
            tokenHash: hash,
            ipHmac: ip,
            ttlSeconds: 900,
            maxLive: 3,
          }),
        ).toBe(true);
        expect((await verify(token)).status).toBe(200);
        const [row] = await q<{ id: string }>("select id from people where email = $1", [email]);
        if (!row) throw new Error("no person");
        return row.id;
      };
      const ann = `ann-${randomUUID()}@example.com`;
      const bob = `bob-${randomUUID()}@example.com`;
      // Each person, of two accounts, already has a GitHub identity.
      for (const email of [ann, bob])
        await q(
          `insert into user_identities (id, person_id, provider, subject, created_at, last_used_at)
           values (gen_random_uuid(), $1, 'github', $2, now(), now())`,
          [await person(email), `gh-${randomUUID()}`],
        );
      // A provider token as a callback leaves it, bound to this browser's cookie.
      const providerToken = async (email: string, subject: string) => {
        const token = newToken();
        const hash = tokenHash(token);
        const cookie = randomBytes(32).toString("base64url");
        await q(
          `insert into magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at,
                                          identity_provider, identity_subject, binding_hash)
           values (gen_random_uuid(), $1, $2, $3, now(), now() + interval '60 seconds', 'github', $4, $5)`,
          [email, hash, "0".repeat(64), subject, sha256Hex(cookie)],
        );
        return { token, hash, cookie };
      };
      const counts = () =>
        q<{ n: number }>(
          `select (select count(*) from sessions)::int + (select count(*) from people)::int
                + (select count(*) from user_identities)::int as n`,
        );
      // A second GitHub subject for the person (the unique (person, provider) branch). The other
      // branch (a subject that becomes another person's mid-sign-in) needs a race; the database
      // test packages/db/test/oauth-login.pg.test.ts covers it.
      for (const email of [ann, bob]) {
        const t = await providerToken(email, `gh-${randomUUID()}`);
        const before = await counts();
        const res = await verify(t.token, t.cookie);
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe("invalid_token");
        expect(res.headers.get("Retry-After")).toBeNull();
        expect(await counts()).toEqual(before);
        const [kept] = await q<{ used: boolean }>(
          "select consumed_at is not null as used from magic_link_tokens where token_hash = $1",
          [t.hash],
        );
        expect(kept?.used).toBe(false);
      }
    } finally {
      await pgx.close();
    }
  });
});
