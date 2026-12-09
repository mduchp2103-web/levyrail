import { ChatIdentityList, ChatLink, ProposeGenericActionResponse } from "@levyrail/contracts/api";
import { startChatLink, withOrg } from "@levyrail/db";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { chatCodeHmac } from "../../apps/api/src/routes/chat-code.js";
import { TELEGRAM_TEXT } from "../../apps/api/src/routes/telegram-webhook.js";
import { describePg } from "../../packages/db/test/pg.js";
import { PRESS_ANSWERS, telegramCallbackData } from "../../packages/notify/src/index.js";
import { useApiFixture } from "../critical/api-fixture.js";
import { agentKey, delegatedWorld, type Side } from "../critical/delegated.js";
import { auditSessionSecret, personSession } from "./person-session-fixture.js";

const webhookSecret = "telegram-lifecycle-fixture";
const codeKey = new Uint8Array(32).fill(11);
const accounts = { A: 101001, B: 102001 } as const;
const chat = (side: Side) => ({ id: accounts[side], type: "private" });
const actor = (side: Side) => ({ id: accounts[side], is_bot: false, first_name: side });

describePg("Telegram link and prompt lifecycle on PostgreSQL", () => {
  const fixture = useApiFixture();
  async function setup() {
    const f = fixture();
    await delegatedWorld(f);
    const people = { A: await personSession(f.pg, f.A.org), B: await personSession(f.pg, f.B.org) };
    const app = createApp({
      db: f.pg.app,
      apiKey: { pepper: "fixture-pepper".repeat(3) },
      session: { sessionSecret: auditSessionSecret },
      chat: { codeKey },
      telegram: { webhookSecret },
    });
    const request = (side: Side, path: string, method = "GET", body?: unknown) =>
      app.request(path, {
        method,
        headers: { ...people[side].headers, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const identities = async (side: Side) => {
      const response = await request(side, "/v1/chat/identities");
      expect(response.status).toBe(200);
      return ChatIdentityList.parse(await response.json()).identities;
    };
    const webhook = (payload: unknown) =>
      app.request("/internal/chat/telegram", {
        method: "POST",
        headers: {
          "X-Telegram-Bot-Api-Secret-Token": webhookSecret,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
    const start = (side: Side, code: string) =>
      webhook({
        message: {
          from: actor(side),
          chat: chat(side),
          text: `/start ${code}`,
        },
      });
    const newCode = async (side: Side) => {
      const response = await request(side, "/v1/chat/links", "POST", { provider: "telegram" });
      expect(response.status).toBe(201);
      return ChatLink.parse(await response.json()).code;
    };
    const link = async (side: Side) => {
      expect(await (await start(side, await newCode(side))).json()).toMatchObject({
        text: TELEGRAM_TEXT.pending,
      });
      const [identity] = await identities(side);
      if (!identity) throw new Error("Missing pending Telegram identity");
      expect(identity).toMatchObject({ state: "pending", destination: String(accounts[side]) });
      expect(
        (await request(side, `/v1/chat/identities/${identity.id}/confirm`, "POST")).status,
      ).toBe(200);
      return identity.id;
    };
    return { f, people, app, request, identities, webhook, start, newCode, link };
  }

  it("refuses an expired link without consuming another org's link", async () => {
    const { f, people, identities, start, newCode } = await setup();
    const { rows } = await f.pg.adminPool.query<{ id: string }>(
      "select id from users where org_id = $1 and person_id = $2",
      [f.A.org, people.A.personId],
    );
    const user = rows[0];
    if (!user) throw new Error("Missing session user");
    const short = "01A2B3C4D5";
    await withOrg(f.pg.app, f.A.org, (tx) =>
      startChatLink(tx, {
        userId: user.id,
        provider: "telegram",
        codeHmac: chatCodeHmac(codeKey, short),
        ttlSeconds: 1,
      }),
    );
    const fresh = await newCode("B");
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const expired = await start("A", short);
    expect(expired.status).toBe(200);
    expect(await expired.json()).toMatchObject({ text: TELEGRAM_TEXT.invalid });
    expect(await identities("A")).toEqual([]);
    expect(await (await start("B", fresh.toLowerCase())).json()).toMatchObject({
      text: TELEGRAM_TEXT.pending,
    });
    expect(await identities("B")).toMatchObject([
      { state: "pending", destination: String(accounts.B) },
    ]);
    expect(await identities("A")).toEqual([]);
  });

  it("rechecks a zero ceiling's currency and a revoked identity against previously delivered buttons", async () => {
    const { f, app, request, webhook, link } = await setup();
    const aId = await link("A");
    await link("B");
    const settings = async (side: Side, currency: string) => {
      expect(
        (
          await request(side, "/v1/notifications/settings", "PUT", {
            chat_enabled: true,
            chat_ceiling: { amount_micros: "0", currency },
            destinations: [],
          })
        ).status,
      ).toBe(200);
    };
    const propose = async (side: Side, label: string) => {
      const response = await app.request("/v1/actions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentKey(f, side)}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `"${label}"`,
        },
        body: JSON.stringify({
          type: "http.request",
          payload: {
            method: "POST",
            url: "https://fixture.example.test/order",
            summary: "fixture order",
          },
          estimate: { amount_micros: "0", currency: "USD" },
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      });
      expect(response.status).toBe(201);
      const action = ProposeGenericActionResponse.parse(await response.json());
      expect(action.policy.decision).toBe("REQUIRE_APPROVAL");
      const { rows } = await f.pg.adminPool.query<{ id: string }>(
        "select id from approval_prompts where org_id = $1 and action_id = $2 and with_buttons",
        [f[side].org, action.action_id],
      );
      if (rows.length !== 1 || !rows[0]) throw new Error("Expected one delivered button prompt");
      return { id: action.action_id, prompt: rows[0].id };
    };
    const press = async (side: Side, prompt: string, query: string) => {
      const response = await webhook({
        callback_query: {
          id: query,
          from: actor(side),
          message: { chat: chat(side) },
          data: telegramCallbackData("approve", prompt),
        },
      });
      expect(response.status).toBe(200);
      return response.json() as Promise<unknown>;
    };
    await settings("A", "USD");
    await settings("B", "USD");
    const a = await propose("A", "chat-a");
    const b = await propose("B", "chat-b");
    await settings("A", "EUR");
    expect(await press("A", a.prompt, "currency")).toMatchObject({
      text: PRESS_ANSWERS.above_ceiling,
    });
    await settings("A", "USD");
    expect((await request("A", `/v1/chat/identities/${aId}`, "DELETE")).status).toBe(200);
    expect(await press("A", a.prompt, "revoked")).toMatchObject({
      text: PRESS_ANSWERS.not_allowed,
    });
    const answers = await Promise.all([
      press("B", b.prompt, "first"),
      press("B", b.prompt, "duplicate"),
    ]);
    expect(answers.map((answer) => (answer as { text: string }).text).sort()).toEqual(
      [PRESS_ANSWERS.approved, PRESS_ANSWERS.already_decided].sort(),
    );
    const { rows } = await f.pg.adminPool.query<{
      org_id: string;
      action_id: string;
      channel: string;
    }>(
      `select p.org_id, p.action_id, e.data->>'channel' as channel
         from approvals p join action_events e on e.org_id = p.org_id and e.action_id = p.action_id
        where p.action_id = any($1::uuid[]) and e.axis = 'authorization' and e.source = 'approval'`,
      [[a.id, b.id]],
    );
    expect(rows).toEqual([{ org_id: f.B.org, action_id: b.id, channel: "telegram" }]);
  });
});
