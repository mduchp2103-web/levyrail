// REAL POSTGRES, F2 spec §2 step 2-4, §4 step 1, §8 item 2: `POST /internal/chat/telegram`, slice 1
// (linking). Two tenants (A, B), a signed-in person in each; codes come from the real session
// route. What is proved: the secret header gates everything (nothing read or written without it);
// only `/start <code>` in a private chat with the sending account links, never a group or a bot;
// the account and the chat come from the update's own fields; a code works once and for its own
// person only; wrong guesses are throttled and then answered with silence; the answer is 200.
import { randomUUID } from "node:crypto";
import { ChatLink } from "@levyrail/contracts/api";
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
import { normalizeChatLinkCode } from "../src/routes/chat-code.js";
import { TELEGRAM_TEXT, telegramLabel } from "../src/routes/telegram-webhook.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const KEY = new Uint8Array(32).fill(5);
const HOOK = "telegram-webhook-secret-0123456789";
const PATH = "/internal/chat/telegram";

describe("telegram label", () => {
  it("is @username, else the first name, plain text, at most 64 characters", () => {
    expect(telegramLabel({ username: "ann_b", first_name: "Ann" })).toBe("@ann_b");
    expect(telegramLabel({ first_name: "Ann\u0000‮\n B" })).toBe("Ann B");
    expect(telegramLabel({ first_name: "é".repeat(70) })).toBe("é".repeat(64));
    expect(telegramLabel({ first_name: "\u0007" })).toBe("Telegram account");
    expect(telegramLabel({})).toBe("Telegram account");
  });
});

describe("a typed link code (Crockford)", () => {
  it("ignores case, hyphens and spaces, and reads O as 0, I and L as 1", () => {
    expect(normalizeChatLinkCode("abcde-fghjk")).toBe("ABCDEFGHJK");
    expect(normalizeChatLinkCode("o0 Il1 lo")).toBe("0011110");
    expect(normalizeChatLinkCode(" 12 34\t5-6-7 ")).toBe("1234567");
    // A character outside the alphabet stays, so the code stays wrong.
    expect(normalizeChatLinkCode("abcU*")).toBe("ABCU*");
  });
});

describe("Telegram webhook, a database error", () => {
  // A database whose every call fails, as a lost connection does; the message quotes a value.
  const broken = new Proxy(
    {},
    {
      get: () => () => {
        throw Object.assign(new Error("connection lost near 'ABCDE12345'"), { code: "57P01" });
      },
    },
  );
  it("is answered 200 with nothing (Telegram does not replay) and logged by its code only", async () => {
    const logged: unknown[][] = [];
    const app = createApp({
      db: broken as never,
      apiKey: { pepper: PEPPER },
      chat: { codeKey: KEY },
      telegram: { webhookSecret: HOOK },
      logger: { error: (...a: unknown[]) => logged.push(a) },
    });
    const send = (body: unknown) =>
      app.request(PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": HOOK },
        body: JSON.stringify(body),
      });
    const link = {
      update_id: 1,
      message: {
        message_id: 1,
        date: 1_700_000_000,
        from: { id: 5, is_bot: false, first_name: "Ann" },
        chat: { id: 5, type: "private" },
        text: "/start ABCDE12345",
      },
    };
    const press = {
      update_id: 2,
      callback_query: { id: "q1", from: { id: 5, is_bot: false }, data: `lr:a:${randomUUID()}` },
    };
    for (const u of [link, press]) {
      const r = await send(u);
      expect(r.status).toBe(200);
      expect(await r.text()).toBe("");
    }
    expect(logged).toEqual([
      ["telegram webhook: database error", "57P01"],
      ["telegram webhook: database error", "57P01"],
    ]);
  });
});

interface Person {
  cookie: string;
  csrf: string;
  user: string;
}

describePg("Telegram webhook, linking (F2 §2, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let n = 0;
  let tg = 7_000_000;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      chat: { codeKey: KEY },
      telegram: { webhookSecret: HOOK },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signIn = async (t: DelegatedTenant): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`t-${id.slice(0, 8)}@example.com`})`,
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
    const a = await delegatedTenant(pgx, `TgA${k}`, 1_000_000n);
    const b = await delegatedTenant(pgx, `TgB${k}`, 1_000_000n);
    return { a, b, pa: await signIn(a), pb: await signIn(b) };
  };
  const newCode = async (p: Person) => {
    const r = await app.request("/v1/chat/links", {
      method: "POST",
      headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "telegram" }),
    });
    expect(r.status).toBe(201);
    return ChatLink.parse(await r.json()).code;
  };
  /** A Telegram update of `text` from account `from` in chat `chat` (private by default). */
  const update = (
    text: unknown,
    from: number,
    o: { chat?: number; type?: string; bot?: boolean; username?: string } = {},
  ) => ({
    update_id: ++tg,
    message: {
      message_id: 1,
      date: 1_700_000_000,
      from: {
        id: from,
        is_bot: o.bot ?? false,
        first_name: "Ann",
        ...(o.username === undefined ? {} : { username: o.username }),
      },
      chat: { id: o.chat ?? from, type: o.type ?? "private" },
      text,
    },
  });
  const hook = (body: unknown, secret: string | null = HOOK) =>
    app.request(PATH, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(secret === null ? {} : { "X-Telegram-Bot-Api-Secret-Token": secret }),
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const replyOf = async (r: Response) => {
    expect(r.status).toBe(200);
    const text = await r.text();
    return text === ""
      ? null
      : (JSON.parse(text) as { method: string; chat_id: number; text: string });
  };
  const identities = (user: string) =>
    queryRows<{
      external_id: string;
      destination: string;
      label: string;
      state: string;
      org: string;
    }>(
      pgx.admin,
      sql`select external_id, destination, destination_label as label, state, org_id::text as org
            from chat_identities where user_id = ${user}::uuid order by linked_at`,
    );
  const openCodes = async (user: string) =>
    (
      await queryRows<{ n: string }>(
        pgx.admin,
        sql`select count(*)::text as n from chat_link_codes where user_id = ${user}::uuid and used_at is null`,
      )
    )[0]?.n;

  it("a code sent as /start in a private chat links a pending identity of its own person only", async () => {
    const { a, b, pa, pb } = await tenants();
    const codeA = await newCode(pa);
    const codeB = await newCode(pb);
    const from = ++tg;
    const r = await replyOf(
      await hook(update(`/start ${codeA.toLowerCase()}`, from, { username: "ann_a" })),
    );
    expect(r).toEqual({
      method: "sendMessage",
      chat_id: from,
      text: TELEGRAM_TEXT.pending,
      link_preview_options: { is_disabled: true },
    });
    expect(await identities(pa.user)).toEqual([
      {
        external_id: String(from),
        destination: String(from),
        label: "@ann_a",
        state: "pending",
        org: a.org,
      },
    ]);
    // B's person and B's code are untouched.
    expect(await identities(pb.user)).toEqual([]);
    expect(await openCodes(pb.user)).toBe("1");
    // The same code again: used, nothing more written.
    const again = await replyOf(await hook(update(`/start ${codeA}`, ++tg)));
    expect(again?.text).toBe(TELEGRAM_TEXT.invalid);
    expect(await identities(pa.user)).toHaveLength(1);
    // B links its own account with its own code, into its own org.
    const fromB = ++tg;
    expect((await replyOf(await hook(update(`/start@LevyrailBot ${codeB}`, fromB))))?.text).toBe(
      TELEGRAM_TEXT.pending,
    );
    expect(await identities(pb.user)).toMatchObject([
      { external_id: String(fromB), org: b.org, label: "Ann" },
    ]);
  });

  it("without the secret header nothing is read or written: 401", async () => {
    const { pa } = await tenants();
    const code = await newCode(pa);
    for (const secret of [null, "", "wrong", `${HOOK}x`]) {
      const r = await hook(update(`/start ${code}`, ++tg), secret);
      expect(r.status).toBe(401);
      expect(await r.text()).not.toContain(code);
    }
    expect(await identities(pa.user)).toEqual([]);
    expect(await openCodes(pa.user)).toBe("1");
  });

  it("a group, a channel, another chat, a bot or another message writes nothing and is not answered", async () => {
    const { pa } = await tenants();
    const code = await newCode(pa);
    const from = ++tg;
    for (const u of [
      update(`/start ${code}`, from, { type: "group", chat: -from }),
      update(`/start ${code}`, from, { type: "supergroup", chat: -100 - from }),
      update(`/start ${code}`, from, { type: "channel", chat: -200 - from }),
      update(`/start ${code}`, from, { chat: from + 1 }),
      update(`/start ${code}`, from, { bot: true }),
      update(code, from),
      update(`hello /start ${code}`, from),
      update(42, from),
      { update_id: ++tg, edited_message: update(`/start ${code}`, from).message },
      { update_id: ++tg, callback_query: { id: "1", from: { id: from }, data: "x" } },
    ])
      expect(await replyOf(await hook(u))).toBeNull();
    for (const raw of ["", "not json", "[]", "null", JSON.stringify({ message: "x" })])
      expect(await replyOf(await hook(raw))).toBeNull();
    expect(await identities(pa.user)).toEqual([]);
    expect(await openCodes(pa.user)).toBe("1");
    // /start alone explains, and writes nothing.
    expect((await replyOf(await hook(update("/start", from))))?.text).toBe(TELEGRAM_TEXT.howTo);
    expect(await openCodes(pa.user)).toBe("1");
  });

  it("wrong codes are throttled per account; past the limit the bot is silent and even a good code waits", async () => {
    const { pa } = await tenants();
    const code = await newCode(pa);
    const from = ++tg;
    for (let i = 0; i < 5; i++)
      expect((await replyOf(await hook(update(`/start WRONG${String(i)}XXXX`, from))))?.text).toBe(
        TELEGRAM_TEXT.invalid,
      );
    expect(await replyOf(await hook(update(`/start WRONG9XXXX`, from)))).toBeNull();
    expect(await replyOf(await hook(update(`/start ${code}`, from)))).toBeNull();
    expect(await identities(pa.user)).toEqual([]);
    // Another account is not throttled by this one's guesses.
    expect((await replyOf(await hook(update(`/start ${code}`, ++tg))))?.text).toBe(
      TELEGRAM_TEXT.pending,
    );
  });

  it("a body over 64 KiB is not read", async () => {
    const { pa } = await tenants();
    const code = await newCode(pa);
    const big = JSON.stringify({ ...update(`/start ${code}`, ++tg), pad: "x".repeat(70_000) });
    expect(await replyOf(await hook(big))).toBeNull();
    expect(await identities(pa.user)).toEqual([]);
  });

  it("a code typed with hyphens, spaces, O for 0 or I/L for 1 links like the code itself", async () => {
    const { pa } = await tenants();
    const code = await newCode(pa);
    const typed = `${code.slice(0, 5)}-${code.slice(5)}`
      .toLowerCase()
      .replace(/0/g, "o")
      .replace(/1/g, "l");
    const from = ++tg;
    expect((await replyOf(await hook(update(`/start ${typed}`, from))))?.text).toBe(
      TELEGRAM_TEXT.pending,
    );
    expect(await identities(pa.user)).toMatchObject([
      { external_id: String(from), state: "pending" },
    ]);
    // With spaces, a second person's code links too.
    const { pb } = await tenants();
    const codeB = await newCode(pb);
    const fromB = ++tg;
    expect(
      (await replyOf(await hook(update(`/start ${codeB.slice(0, 5)} ${codeB.slice(5)}`, fromB))))
        ?.text,
    ).toBe(TELEGRAM_TEXT.pending);
    expect(await identities(pb.user)).toMatchObject([{ external_id: String(fromB) }]);
  });

  it("is not registered without the webhook secret", async () => {
    const bare = createApp({ db: pgx.app, apiKey: { pepper: PEPPER }, chat: { codeKey: KEY } });
    const r = await bare.request(PATH, {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": HOOK },
      body: "{}",
    });
    expect(r.status).toBe(404);
  });
});
