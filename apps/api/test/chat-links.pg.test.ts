// REAL POSTGRES, docs/api-spec-v1.md §4.15 and F2 spec §2: the four chat-linking routes under role
// levyrail_app. Two tenants (A, B), two people in A. What is proved: only a signed-in person links,
// confirms or revokes, never a key; the user is the session's own and never the body's; a code is
// stored only as its HMAC; a person sees and moves only their own identities.
import { randomUUID } from "node:crypto";
import { ChatIdentity, ChatIdentityList, ChatLink } from "@levyrail/contracts/api";
import {
  type ApiKeyScope,
  createApiKey,
  installSlackWorkspace,
  redeemChatLinkCode,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { CHAT_CODE_ALPHABET, chatCodeHmac, newChatLinkCode } from "../src/routes/chat-code.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const KEY = new Uint8Array(32).fill(7);

describe("chat link code (§4.15)", () => {
  it("is 10 characters of the alphabet, every letter reachable, and its HMAC is hex", () => {
    const all = new Uint8Array(32).map((_, i) => i);
    expect(newChatLinkCode(() => all.slice(0, 10))).toBe("0123456789");
    expect(newChatLinkCode(() => new Uint8Array(10).fill(255))).toBe("ZZZZZZZZZZ");
    expect(newChatLinkCode(() => all.slice(10, 20))).toBe("ABCDEFGHJK");
    expect(newChatLinkCode(() => all.slice(22, 32))).toBe("PQRSTVWXYZ");
    // Only the low 5 bits count: 32 + i is the same letter as i.
    expect(newChatLinkCode(() => all.slice(0, 10).map((b) => b + 224))).toBe("0123456789");
    expect(CHAT_CODE_ALPHABET).toHaveLength(32);
    expect(newChatLinkCode()).toMatch(/^[0-9A-HJKMNP-TV-Z]{10}$/);
    expect(chatCodeHmac(KEY, "ABC")).toMatch(/^[0-9a-f]{64}$/);
    expect(chatCodeHmac(KEY, "ABC")).not.toBe(chatCodeHmac(new Uint8Array(32).fill(8), "ABC"));
  });
  it("refuses a key shorter than 32 bytes", () => {
    expect(() => chatCodeHmac(new Uint8Array(31), "ABC")).toThrow(RangeError);
  });
});

interface Person {
  cookie: string;
  csrf: string;
  user: string;
}

describePg("chat linking routes (§4.15, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      chat: { codeKey: KEY },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signIn = async (t: DelegatedTenant): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`c-${id.slice(0, 8)}@example.com`})`,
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
    };
  };
  const tenants = async () => {
    const k = String(++n);
    const a = await delegatedTenant(pgx, `ChA${k}`, 1_000_000n);
    const b = await delegatedTenant(pgx, `ChB${k}`, 1_000_000n);
    return { a, b, pa: await signIn(a), pa2: await signIn(a), pb: await signIn(b) };
  };
  const send = (p: Person, method: string, path: string, body?: unknown, csrf = true) =>
    app.request(path, {
      method,
      headers: {
        Cookie: p.cookie,
        ...(csrf ? { "X-CSRF-Token": p.csrf } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const code = async (r: Response) => ((await r.json()) as { code?: string }).code;
  const link = async (p: Person, provider = "telegram") => {
    const r = await send(p, "POST", "/v1/chat/links", { provider });
    expect(r.status).toBe(201);
    return ChatLink.parse(await r.json());
  };
  /** The provider's webhook, as the bot will call it: no org, the HMAC of the code. */
  const redeem = (c: string, externalId: string, provider: "telegram" | "slack" = "telegram") =>
    redeemChatLinkCode(pgx.app, {
      provider,
      externalId,
      destination: externalId,
      destinationLabel: `@u${externalId}`,
      codeHmac: chatCodeHmac(KEY, c),
    });
  const list = async (p: Person) => {
    const r = await send(p, "GET", "/v1/chat/identities");
    expect(r.status).toBe(200);
    return ChatIdentityList.parse(await r.json()).identities;
  };
  const pending = async (p: Person, externalId: string) => {
    expect(await redeem((await link(p)).code, externalId)).toBe("pending");
    const [first] = await list(p);
    if (first === undefined) throw new Error("no identity");
    return first;
  };
  const external = () => String(1_000_000 + ++n);
  const key = async (t: DelegatedTenant, scopes: ApiKeyScope[], agent: boolean) =>
    (
      await createApiKey(pgx.admin, t.org, scopes, {
        pepper: PEPPER,
        ...(agent ? { agentId: t.agent } : { userId: t.user }),
      })
    ).key;
  const codes = (user: string) =>
    queryRows<{ user_id: string; code_hmac: string }>(
      pgx.admin,
      sql`select user_id::text, code_hmac from chat_link_codes where user_id = ${user}::uuid`,
    );

  it("no key links, lists, confirms or revokes: an agent key by kind, a human key as not a session", async () => {
    const { a, pa } = await tenants();
    const agent = await key(a, ["actions:write", "actions:read"], true);
    const human = await key(a, ["actions:read", "policies:write", "kill_switch:write"], false);
    const id = randomUUID();
    const routes: [string, string, unknown][] = [
      ["POST", "/v1/chat/links", { provider: "telegram" }],
      ["GET", "/v1/chat/identities", undefined],
      ["POST", `/v1/chat/identities/${id}/confirm`, undefined],
      ["DELETE", `/v1/chat/identities/${id}`, undefined],
    ];
    for (const [method, path, body] of routes) {
      for (const [k, want] of [
        [agent, "wrong_principal_kind"],
        [human, "session_required"],
      ] as const) {
        const r = await app.request(path, {
          method,
          headers: {
            Authorization: `Bearer ${k}`,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        expect([path, r.status, await code(r)]).toEqual([path, 403, want]);
      }
      const none = await app.request(path, { method });
      expect(none.status).toBe(401);
    }
    expect(await codes(pa.user)).toEqual([]);
  });

  it("a write without the CSRF header is refused and stores no code", async () => {
    const { pa } = await tenants();
    const r = await send(pa, "POST", "/v1/chat/links", { provider: "telegram" }, false);
    expect(r.status).toBe(403);
    expect(await codes(pa.user)).toEqual([]);
  });

  it("a code belongs to the session's user, never to a user the body names, and is stored only as its HMAC", async () => {
    const { pa, pa2 } = await tenants();
    const named = await send(pa, "POST", "/v1/chat/links", {
      provider: "telegram",
      user_id: pa2.user,
    });
    expect([named.status, await code(named)]).toEqual([400, "validation_failed"]);
    const before = Date.now();
    const made = await link(pa);
    expect(made.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{10}$/);
    const ttl = Date.parse(made.expires_at) - before;
    expect(ttl).toBeGreaterThan(590_000);
    expect(ttl).toBeLessThanOrEqual(605_000);
    expect(await codes(pa.user)).toEqual([
      { user_id: pa.user, code_hmac: chatCodeHmac(KEY, made.code) },
    ]);
    expect(await codes(pa2.user)).toEqual([]);
    const plain = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from chat_link_codes where code_hmac = ${made.code}`,
    );
    expect(plain).toEqual([{ n: "0" }]);
  });

  it("refuses a body that is not a link request", async () => {
    const { pa } = await tenants();
    for (const body of [{}, { provider: "email" }, { provider: "telegram", extra: 1 }, []]) {
      const r = await send(pa, "POST", "/v1/chat/links", body);
      expect([JSON.stringify(body), r.status]).toEqual([JSON.stringify(body), 400]);
    }
    const raw = await app.request("/v1/chat/links", {
      method: "POST",
      headers: { Cookie: pa.cookie, "X-CSRF-Token": pa.csrf, "Content-Type": "application/json" },
      body: "{",
    });
    expect(raw.status).toBe(400);
    expect(await codes(pa.user)).toEqual([]);
  });

  it("a fourth open code is 409 too_many_open_codes; another person of the org still gets one", async () => {
    const { pa, pa2 } = await tenants();
    for (let i = 0; i < 3; i++) await link(pa, i === 1 ? "slack" : "telegram");
    const fourth = await send(pa, "POST", "/v1/chat/links", { provider: "telegram" });
    expect([fourth.status, await code(fourth)]).toEqual([409, "too_many_open_codes"]);
    expect(await codes(pa.user)).toHaveLength(3);
    await link(pa2);
  });

  it("link, redeem, confirm, revoke: the identity goes pending → live → revoked, and a second revoke answers the same", async () => {
    const { pa } = await tenants();
    const ext = external();
    const p = await pending(pa, ext);
    expect(p).toMatchObject({
      provider: "telegram",
      destination_label: `@u${ext}`,
      state: "pending",
      revoked_at: null,
    });

    const confirmed = await send(pa, "POST", `/v1/chat/identities/${p.id}/confirm`);
    expect(confirmed.status).toBe(200);
    const live = ChatIdentity.parse(await confirmed.json());
    expect(live).toEqual({ ...p, state: "live" });
    // Confirmed once: a second confirm finds no pending identity.
    const again = await send(pa, "POST", `/v1/chat/identities/${p.id}/confirm`);
    expect([again.status, await code(again)]).toEqual([404, "not_found"]);

    const revoked = await send(pa, "DELETE", `/v1/chat/identities/${p.id}`);
    expect(revoked.status).toBe(200);
    const gone = ChatIdentity.parse(await revoked.json());
    expect(gone.state).toBe("revoked");
    expect(gone.revoked_at).not.toBeNull();
    const twice = await send(pa, "DELETE", `/v1/chat/identities/${p.id}`);
    expect(twice.status).toBe(200);
    expect(ChatIdentity.parse(await twice.json())).toEqual(gone);
    expect(await list(pa)).toEqual([gone]);
  });

  it("a code works once, and only for its provider", async () => {
    const { a, pa } = await tenants();
    const made = await link(pa, "slack");
    expect(await redeem(made.code, external(), "telegram")).toBe("invalid");
    // Migration 0088 (f2 §6, #947): a Slack code links only inside its org's own installation,
    // as `<team>:<user>` with a direct message as the destination.
    const team = `T0CH${String(++n)}`;
    await installSlackWorkspace(pgx.app, a.org, {
      id: randomUUID(),
      userId: pa.user,
      teamId: team,
      sealed: { keyId: "k1", nonce: new Uint8Array(12), ciphertext: new Uint8Array(40) },
    });
    const slack = (user: string) =>
      redeemChatLinkCode(pgx.app, {
        provider: "slack",
        externalId: `${team}:${user}`,
        destination: `D0CHAT${String(1000 + ++n)}`,
        destinationLabel: `@${user}`,
        codeHmac: chatCodeHmac(KEY, made.code),
      });
    expect(await slack("U0FIRST")).toBe("pending");
    expect(await slack("U0OTHER")).toBe("invalid");
    expect((await list(pa)).map((i) => i.provider)).toEqual(["slack"]);
  });

  it("a second live identity of the same provider is 409 identity_conflict, and stays pending", async () => {
    const { pa } = await tenants();
    const first = await pending(pa, external());
    expect((await send(pa, "POST", `/v1/chat/identities/${first.id}/confirm`)).status).toBe(200);
    const second = await pending(pa, external());
    const r = await send(pa, "POST", `/v1/chat/identities/${second.id}/confirm`);
    expect([r.status, await code(r)]).toEqual([409, "identity_conflict"]);
    expect((await list(pa)).find((i) => i.id === second.id)?.state).toBe("pending");
  });

  it("one chat account is live for one person only, across orgs: the second confirm is 409", async () => {
    const { pa, pb } = await tenants();
    const ext = external();
    const a = await pending(pa, ext);
    const b = await pending(pb, ext);
    expect((await send(pa, "POST", `/v1/chat/identities/${a.id}/confirm`)).status).toBe(200);
    const r = await send(pb, "POST", `/v1/chat/identities/${b.id}/confirm`);
    expect([r.status, await code(r)]).toEqual([409, "identity_conflict"]);
  });

  it("an identity shows its own chat as destination, which a telegram alert destination takes once live", async () => {
    const { pa, pb } = await tenants();
    const ext = external();
    const p = await pending(pa, ext);
    expect(p.destination).toBe(ext);
    const confirmed = await send(pa, "POST", `/v1/chat/identities/${p.id}/confirm`);
    const live = ChatIdentity.parse(await confirmed.json());
    expect(live.destination).toBe(ext);
    const settings = {
      chat_enabled: false,
      chat_ceiling: null,
      destinations: [
        {
          channel: "telegram",
          destination: live.destination,
          events: ["kill_switch_on"],
          enabled: true,
        },
      ],
    };
    expect((await send(pa, "PUT", "/v1/notifications/settings", settings)).status).toBe(200);
    // Another org's person cannot use that chat: it is not one of their org's live identities.
    expect((await send(pb, "PUT", "/v1/notifications/settings", settings)).status).toBe(400);
    expect((await list(pb)).map((i) => i.destination)).toEqual([]);
    const gone = ChatIdentity.parse(
      await (await send(pa, "DELETE", `/v1/chat/identities/${p.id}`)).json(),
    );
    expect(gone.destination).toBe(ext);
  });

  it("a person sees, confirms and revokes only their own: another person of the org and another org get 404", async () => {
    const { pa, pa2, pb } = await tenants();
    const mine = await pending(pa, external());
    expect(await list(pa2)).toEqual([]);
    expect(await list(pb)).toEqual([]);
    for (const other of [pa2, pb]) {
      for (const [method, path] of [
        ["POST", `/v1/chat/identities/${mine.id}/confirm`],
        ["DELETE", `/v1/chat/identities/${mine.id}`],
      ] as const) {
        const r = await send(other, method, path);
        expect([path, r.status, await code(r)]).toEqual([path, 404, "not_found"]);
      }
    }
    expect(await list(pa)).toEqual([mine]);
  });

  it("an unknown or malformed id is the same 404; a query on the list is 400", async () => {
    const { pa } = await tenants();
    for (const id of [randomUUID(), "not-a-uuid", "00000000-0000-0000-0000-00000000000G"]) {
      for (const [method, path] of [
        ["POST", `/v1/chat/identities/${id}/confirm`],
        ["DELETE", `/v1/chat/identities/${id}`],
      ] as const) {
        const r = await send(pa, method, path);
        expect([path, r.status, await code(r)]).toEqual([path, 404, "not_found"]);
      }
    }
    const q = await send(pa, "GET", "/v1/chat/identities?user_id=x");
    expect([q.status, await code(q)]).toEqual([400, "validation_failed"]);
  });

  it("without the code key the routes do not exist", async () => {
    const { pa } = await tenants();
    const bare = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
    });
    const r = await bare.request("/v1/chat/links", {
      method: "POST",
      headers: { Cookie: pa.cookie, "X-CSRF-Token": pa.csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "telegram" }),
    });
    expect([r.status, await code(r)]).toEqual([404, "not_found"]);
    expect(await codes(pa.user)).toEqual([]);
  });
});
