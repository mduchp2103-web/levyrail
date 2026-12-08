// REAL POSTGRES, F2 spec §4 and §8 items 3 and 4: `POST /internal/chat/telegram`, slice 2 (the press
// of a prompt's buttons). Two tenants (A, B), each with a live Telegram identity and a pending
// action whose prompt has buttons. What is proved: the pressing account comes from the update's
// `callback_query.from`, the tenant from `resolve_chat_press`, never from the body; B's account
// cannot press A's prompt and learns nothing about it; a press decides once with the prompt's
// stored hash, and a later press of either button decides nothing; two concurrent presses give one
// decision; what the org is NOW (ceiling, chat off, locked) refuses and keeps the prompt open; an
// ended action is never approved; the answer is `answerCallbackQuery` with one closed text.
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import {
  approvalPrompts,
  approvals,
  cancelAction,
  confirmChatIdentity,
  listChatIdentities,
  proposeGenericAction,
  redeemChatLinkCode,
  startChatLink,
  withOrg,
  writeNotificationSettings,
} from "@levyrail/db";
import { PRESS_ANSWERS, telegramCallbackData } from "@levyrail/notify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hex } from "../../../packages/db/test/action-fixtures.js";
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
import { createApp } from "../src/index.js";
import { pressResult } from "../src/routes/telegram-webhook.js";
import { PEPPER } from "./actions-harness.js";

const HOOK = "telegram-webhook-secret-0123456789";
const PATH = "/internal/chat/telegram";
const HOUR = 3_600_000;
const registry = createRegistry([httpRequestAdapter]);
type K = "A" | "B";

describe("the answer to a press", () => {
  it("is the outcome; a later press after a decision is already_decided; a dead identity is not_allowed", () => {
    expect(pressResult("approved", true)).toBe("approved");
    expect(pressResult("rejected", true)).toBe("rejected");
    expect(pressResult("approved", false)).toBe("already_decided");
    expect(pressResult("rejected", false)).toBe("already_decided");
    expect(pressResult("action_expired", false)).toBe("action_expired");
    expect(pressResult("not_pending", false)).toBe("not_pending");
    expect(pressResult("identity_not_live", true)).toBe("not_allowed");
    expect(pressResult("chat_off", true)).toBe("chat_off");
    // Every answer is short enough for answerCallbackQuery (200 characters).
    for (const t of Object.values(PRESS_ANSWERS)) expect(t.length).toBeLessThanOrEqual(200);
  });
});

describePg("Telegram webhook, button presses (F2 §4, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  const ten = {} as Record<K, DelegatedTenant>;
  /** The Telegram account of each tenant's user, live. */
  const account = { A: 9_100_001, B: 9_200_001 } as const;
  let n = 0;
  let q = 0;

  const link = async (k: K, externalId: number) => {
    const c = hex(`tg-press:${String(++n)}`);
    const userId = ten[k].user;
    await withOrg(pgx.app, ten[k].org, (tx) =>
      startChatLink(tx, { userId, provider: "telegram", codeHmac: c, ttlSeconds: 600 }),
    );
    expect(
      await redeemChatLinkCode(pgx.app, {
        provider: "telegram",
        externalId: String(externalId),
        destination: String(externalId),
        destinationLabel: "@h",
        codeHmac: c,
      }),
    ).toBe("pending");
    const mine = await withOrg(pgx.app, ten[k].org, (tx) => listChatIdentities(tx, { userId }));
    const identityId = mine.find((i) => i.state === "pending")?.id ?? "";
    expect(
      await withOrg(pgx.app, ten[k].org, (tx) => confirmChatIdentity(tx, { userId, identityId })),
    ).toBe("live");
  };
  const settings = (k: K, chatEnabled: boolean, ceiling: [bigint, string] | null = null) =>
    withOrg(pgx.app, ten[k].org, (tx) =>
      writeNotificationSettings(tx, {
        userId: ten[k].user,
        chatEnabled,
        chatCeiling: ceiling === null ? null : { amountMicros: ceiling[0], currency: ceiling[1] },
        destinations: [],
      }),
    );
  /** A pending action of tenant k with buttons; its one prompt. */
  const offered = async (k: K, micros = "1000") => {
    const now = new Date();
    const action = await withOrg(pgx.app, ten[k].org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: ten[k].org, agentId: ten[k].agent },
        {
          idempotencyKey: `tp-${String(++n)}`,
          type: "http.request",
          payload: {
            method: "POST",
            url: `https://api.example.com/v1/orders/${String(n)}`,
            summary: "Create an order",
          },
          estimate: { amount_micros: micros, currency: "USD" },
          expiresAt: new Date(Math.floor(now.getTime() / 1000) * 1000 + HOUR),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: ten[k].keys[0],
          chatButtons: true,
        },
        now,
      ),
    ).then((p) => p.actionId);
    const [p, ...more] = await pgx.admin
      .select()
      .from(approvalPrompts)
      .where(sql`${approvalPrompts.actionId} = ${action}`);
    expect(more).toEqual([]);
    if (p === undefined) throw new Error("no prompt");
    return { action, prompt: p.id };
  };
  const state = async (actionId: string) =>
    (
      await queryRows<{ s: string }>(
        pgx.admin,
        sql`select authorization_status as s from actions where id = ${actionId}::uuid`,
      )
    )[0]?.s;
  const decisions = async (actionId: string) =>
    (
      await pgx.admin
        .select()
        .from(approvals)
        .where(sql`${approvals.actionId} = ${actionId}`)
    ).map((a) => ({ decision: a.decision, user: a.approverUserId }));
  const used = async (promptId: string) =>
    (
      await queryRows<{ used: boolean }>(
        pgx.admin,
        sql`select used_at is not null as used from approval_prompts where id = ${promptId}::uuid`,
      )
    )[0]?.used;
  const refused = async (k: K) =>
    (
      await queryRows<{ n: number }>(
        pgx.admin,
        sql`select coalesce(sum(refused), 0)::int as n from chat_press_refusals where org_id = ${ten[k].org}::uuid`,
      )
    )[0]?.n;

  /** A press of a button by the Telegram account `from`. */
  const pressUpdate = (from: number, data: unknown, o: { bot?: boolean; id?: unknown } = {}) => ({
    update_id: ++n,
    callback_query: {
      id: o.id ?? `cq-${String(++q)}`,
      from: { id: from, is_bot: o.bot ?? false, first_name: "Ann" },
      message: { message_id: 1, chat: { id: from, type: "private" } },
      chat_instance: "-1",
      data,
    },
  });
  const hook = (body: unknown, secret: string | null = HOOK, a = app) =>
    a.request(PATH, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(secret === null ? {} : { "X-Telegram-Bot-Api-Secret-Token": secret }),
      },
      body: JSON.stringify(body),
    });
  /** The webhook's answer: `null` for an empty 200. */
  const answerOf = async (r: Response) => {
    expect(r.status).toBe(200);
    const text = await r.text();
    return text === ""
      ? null
      : (JSON.parse(text) as { method: string; callback_query_id: string; text: string });
  };
  const press = async (
    from: number,
    promptId: string,
    d: "approve" | "reject",
    a = app,
  ): Promise<string | undefined> => {
    const u = pressUpdate(from, telegramCallbackData(d, promptId));
    const ans = await answerOf(await hook(u, HOOK, a));
    expect(ans).toMatchObject({
      method: "answerCallbackQuery",
      callback_query_id: u.callback_query.id,
    });
    return Object.entries(PRESS_ANSWERS).find(([, t]) => t === ans?.text)?.[0];
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      chat: { codeKey: new Uint8Array(32).fill(5) },
      telegram: { webhookSecret: HOOK },
    });
    for (const k of ["A", "B"] as const) {
      ten[k] = await delegatedTenant(pgx, `TgP${k}`, 1_000_000_000n);
      await link(k, account[k]);
    }
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    for (const k of ["A", "B"] as const) await settings(k, true);
  });

  it("A's own account approves A's prompt once; a later press of either button decides nothing", async () => {
    const o = await offered("A");
    expect(await press(account.A, o.prompt, "approve")).toBe("approved");
    expect(await state(o.action)).toBe("AUTHORIZED");
    expect(await decisions(o.action)).toEqual([{ decision: "approve", user: ten.A.user }]);
    expect(await press(account.A, o.prompt, "reject")).toBe("already_decided");
    expect(await press(account.A, o.prompt, "approve")).toBe("already_decided");
    expect(await state(o.action)).toBe("AUTHORIZED");
    expect(await decisions(o.action)).toHaveLength(1);
    // B's own prompt, B's own account: rejected, in B's org only.
    const b = await offered("B");
    expect(await press(account.B, b.prompt, "reject")).toBe("rejected");
    expect(await decisions(b.action)).toEqual([{ decision: "reject", user: ten.B.user }]);
  });

  it("B's account, or an unlinked one, cannot press A's prompt: not_allowed, nothing decided, the prompt stays open", async () => {
    const o = await offered("A");
    const before = await refused("A");
    for (const from of [account.B, 9_999_999])
      for (const d of ["approve", "reject"] as const)
        expect(await press(from, o.prompt, d)).toBe("not_allowed");
    // A prompt that does not exist answers the same: nothing tells it apart.
    expect(await press(account.B, "00000000-0000-4000-8000-000000000000", "approve")).toBe(
      "not_allowed",
    );
    expect(await state(o.action)).toBe("PENDING");
    expect(await decisions(o.action)).toEqual([]);
    expect(await used(o.prompt)).toBe(false);
    expect(await refused("A")).toBe((before ?? 0) + 4);
    expect(await refused("B")).toBe(0);
    // The tenant is not in the body: the chat of the message does not matter either.
    const u = pressUpdate(account.B, telegramCallbackData("approve", o.prompt));
    u.callback_query.message.chat.id = account.A;
    expect((await answerOf(await hook(u)))?.text).toBe(PRESS_ANSWERS.not_allowed);
    // Then A's own account decides it.
    expect(await press(account.A, o.prompt, "approve")).toBe("approved");
  });

  it("six concurrent presses of one prompt, both buttons: exactly one decision", async () => {
    const o = await offered("A");
    const answers = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        press(account.A, o.prompt, i % 2 === 0 ? "approve" : "reject"),
      ),
    );
    const decided = answers.filter((a) => a === "approved" || a === "rejected");
    expect(decided).toHaveLength(1);
    expect(answers.filter((a) => a === "already_decided")).toHaveLength(5);
    expect(await decisions(o.action)).toHaveLength(1);
  });

  it("what the org is now refuses and keeps the prompt open: a lowered ceiling, chat off, a locked account", async () => {
    const o = await offered("A", "500");
    await settings("A", true, [499n, "USD"]);
    expect(await press(account.A, o.prompt, "approve")).toBe("above_ceiling");
    await settings("A", false);
    expect(await press(account.A, o.prompt, "approve")).toBe("chat_off");
    await settings("A", true, [500n, "USD"]);
    await pgx.admin.execute(sql`select * from lock_account(${ten.A.org}::uuid, 'ops', 'test')`);
    try {
      expect(await press(account.A, o.prompt, "approve")).toBe("account_locked");
      // B is not locked.
      const b = await offered("B");
      expect(await press(account.B, b.prompt, "approve")).toBe("approved");
    } finally {
      await pgx.admin.execute(
        sql`select * from unlock_account(${ten.A.org}::uuid, 'ops', 'cleared')`,
      );
    }
    expect(await state(o.action)).toBe("PENDING");
    expect(await used(o.prompt)).toBe(false);
    expect(await press(account.A, o.prompt, "approve")).toBe("approved");
  });

  it("an ended action is never approved: cancelled is not_pending, expired is action_expired, each time", async () => {
    const cancelled = await offered("A");
    await withOrg(pgx.app, ten.A.org, (tx) =>
      cancelAction(tx, { orgId: ten.A.org, userId: ten.A.user }, cancelled.action, new Date()),
    );
    expect(await press(account.A, cancelled.prompt, "approve")).toBe("not_pending");
    expect(await press(account.A, cancelled.prompt, "approve")).toBe("not_pending");
    // The server's clock past the expiry.
    const late = await offered("A");
    const later = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      chat: { codeKey: new Uint8Array(32).fill(5) },
      telegram: { webhookSecret: HOOK },
      now: () => new Date(Date.now() + 2 * HOUR),
    });
    expect(await press(account.A, late.prompt, "approve", later)).toBe("action_expired");
    expect(await press(account.A, late.prompt, "reject", later)).toBe("action_expired");
    expect(await state(late.action)).toBe("EXPIRED");
    expect(await decisions(cancelled.action)).toEqual([]);
    expect(await decisions(late.action)).toEqual([]);
  });

  it("not one of our buttons, a bot, a bad query id or no secret: nothing decided, no answer (401 without the secret)", async () => {
    const o = await offered("A");
    const data = telegramCallbackData("approve", o.prompt);
    for (const u of [
      pressUpdate(account.A, "x"),
      pressUpdate(account.A, `lr:x:${o.prompt}`),
      pressUpdate(account.A, `${data} `),
      pressUpdate(account.A, data.toUpperCase()),
      pressUpdate(account.A, 42),
      pressUpdate(account.A, data, { bot: true }),
      pressUpdate(account.A, data, { id: 7 }),
      pressUpdate(account.A, data, { id: "" }),
      pressUpdate(-account.A, data),
      { update_id: ++n, callback_query: { id: "1", data } },
    ])
      expect(await answerOf(await hook(u))).toBeNull();
    for (const secret of [null, "wrong"]) {
      const r = await hook(pressUpdate(account.A, data), secret);
      expect(r.status).toBe(401);
    }
    expect(await state(o.action)).toBe("PENDING");
    expect(await used(o.prompt)).toBe(false);
    expect(await press(account.A, o.prompt, "approve")).toBe("approved");
  });
});
