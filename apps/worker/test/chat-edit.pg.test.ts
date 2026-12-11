// REAL POSTGRES: the worker's edit of a sent approval prompt once its action is decided (F2-c3,
// f2 spec §3 and §5, migration 0103). Two tenants, each with its own agent, key and private
// Telegram chat. The provider is a function of the test: nothing leaves the machine.
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import {
  type Db,
  actions,
  claimChatPromptEdits,
  confirmChatIdentity,
  decideApproval,
  listChatIdentities,
  proposeGenericAction,
  redeemChatLinkCode,
  startChatLink,
  withOrg,
  writeNotificationSettings,
} from "@levyrail/db";
import type { DeliveryAttempt, TelegramMessage } from "@levyrail/notify";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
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
import { type TelegramEdit, runChatPromptEdits } from "../src/chat-edit.js";
import { loadConfig, sendChatDeliveries } from "../src/index.js";
import { chatSendSettings } from "../src/main.js";

type K = "A" | "B";
const registry = createRegistry([httpRequestAdapter]);
const HOUR = 3_600_000;
const CHAT = { A: "7101", B: "8101" } as const;
const answer = (status: number, body: unknown, retryAfterSeconds?: number): DeliveryAttempt => ({
  provider: "telegram",
  outcome: "response",
  status,
  body,
  ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
});
const edited = answer(200, { ok: true, result: { message_id: 1 } });

describePg("the worker edits a sent prompt once its action is decided (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, DelegatedTenant>;
  const agentName = {} as Record<K, string>;
  let n = 0;
  let msg = 1000;
  let calls: { chatId: string; messageId: string; message: TelegramMessage }[] = [];
  const editor =
    (reply: (chatId: string) => DeliveryAttempt | Promise<DeliveryAttempt>): TelegramEdit =>
    async (chatId, messageId, message) => {
      calls.push({ chatId, messageId, message });
      return reply(chatId);
    };
  const run = (telegram: TelegramEdit | undefined) => runChatPromptEdits({ db: app, telegram });

  /** A pending http.request of tenant k whose prompt was sent; returns it and its message id. */
  const prompted = async (k: K) => {
    const now = new Date();
    const { actionId } = await withOrg(app, ten[k].org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: ten[k].org, agentId: ten[k].agent },
        {
          idempotencyKey: `e-${String(++n)}`,
          type: "http.request",
          payload: {
            method: "POST",
            url: `https://api.example.com/v1/${k}/secret-path`,
            summary: `Words of tenant ${k}`,
          },
          estimate: { amount_micros: "1000", currency: "USD" },
          expiresAt: new Date(Math.floor(now.getTime() / 1000) * 1000 + HOUR),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: ten[k].keys[0],
          chatButtons: true,
        },
        now,
      ),
    );
    const id = ++msg;
    const sent = await sendChatDeliveries({
      db: app,
      dashboardOrigin: "https://app.example.test",
      telegram: () => Promise.resolve(answer(200, { ok: true, result: { message_id: id } })),
    });
    expect(sent.sent).toBe(1);
    return { actionId, messageId: String(id) };
  };
  const decide = (k: K, actionId: string, decision: "approve" | "reject") =>
    withOrg(app, ten[k].org, async (tx) => {
      const [a] = await tx
        .select({ h: actions.snapshotHash })
        .from(actions)
        .where(eq(actions.id, actionId));
      await decideApproval(
        tx,
        { orgId: ten[k].org, userId: ten[k].user },
        actionId,
        { decision, snapshotHash: a?.h ?? "" },
        new Date(),
      );
    });
  const edit = async (actionId: string) => {
    const [r] = await queryRows<{
      status: string;
      attempt: number;
      reason: string | null;
      due_in: number;
    }>(
      pgx.admin,
      sql`select status, attempt, failure_reason as reason,
                 round(extract(epoch from next_attempt_at - clock_timestamp()))::int as due_in
            from chat_prompt_edits where action_id = ${actionId}::uuid`,
    );
    return r;
  };
  const lapse = () =>
    pgx.admin.execute(sql`update chat_prompt_edits set next_attempt_at = clock_timestamp()
                           where status = 'pending'`);

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const t = await delegatedTenant(pgx, `Ce${k}`, 1_000_000_000n);
      ten[k] = t;
      const [ag] = await queryRows<{ name: string }>(
        pgx.admin,
        sql`select name from action_agents where id = ${t.agent}::uuid`,
      );
      agentName[k] = ag?.name ?? "";
      const c = hex(`edit-code:${k}`);
      await withOrg(app, t.org, (tx) =>
        startChatLink(tx, { userId: t.user, provider: "telegram", codeHmac: c, ttlSeconds: 600 }),
      );
      await redeemChatLinkCode(app, {
        provider: "telegram",
        externalId: CHAT[k],
        destination: CHAT[k],
        destinationLabel: `@h${CHAT[k]}`,
        codeHmac: c,
      });
      await withOrg(app, t.org, async (tx) => {
        const [i] = await listChatIdentities(tx, { userId: t.user });
        await confirmChatIdentity(tx, { userId: t.user, identityId: i?.id ?? "" });
        await writeNotificationSettings(tx, {
          userId: t.user,
          chatEnabled: true,
          chatCeiling: null,
          destinations: [],
        });
      });
    }
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    calls = [];
    // Whatever an earlier case left due is closed, so each case sees only its own rows.
    await pgx.admin.execute(
      sql`update chat_deliveries set status = 'failed', failure_reason = 'test_reset',
                 finished_at = clock_timestamp() where status in ('pending', 'retry')`,
    );
    await pgx.admin.execute(
      sql`update chat_prompt_edits set status = 'failed', failure_reason = 'test_reset',
                 finished_at = clock_timestamp() where status = 'pending'`,
    );
  });

  it("edits each tenant's own message once, with the status, no buttons and none of the action's content", async () => {
    const a = await prompted("A");
    const b = await prompted("B");
    expect(await run(editor(() => edited))).toEqual({
      done: 0,
      retry: 0,
      failed: 0,
      unrecorded: 0,
    });
    await decide("A", a.actionId, "approve");
    await decide("B", b.actionId, "reject");
    expect(await run(editor(() => edited))).toEqual({
      done: 2,
      retry: 0,
      failed: 0,
      unrecorded: 0,
    });
    expect(calls.map((c) => [c.chatId, c.messageId]).sort()).toEqual(
      [
        [CHAT.A, a.messageId],
        [CHAT.B, b.messageId],
      ].sort(),
    );
    for (const [k, status, other] of [
      ["A", "AUTHORIZED", "B"],
      ["B", "REJECTED", "A"],
    ] as const) {
      const m = calls.find((c) => c.chatId === CHAT[k])?.message;
      if (m === undefined) throw new Error("no call");
      expect(m.text).toContain(`<code>${status}</code>`);
      expect(m.text).toContain("<code>http.request</code>");
      expect(m.reply_markup).toEqual({ inline_keyboard: [] });
      expect(m.parse_mode).toBe("HTML");
      expect(m.link_preview_options).toEqual({ is_disabled: true });
      for (const t of [k, other] as const)
        for (const never of ["secret-path", `Words of tenant ${t}`, agentName[t]])
          expect(m.text).not.toContain(never);
    }
    expect(await edit(a.actionId)).toMatchObject({ status: "done", attempt: 1, reason: null });
    expect(await edit(b.actionId)).toMatchObject({ status: "done", attempt: 1, reason: null });
    // Nothing is due any more.
    expect((await run(editor(() => edited))).done).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("a provider that is busy or unreachable, or a call that throws, is tried again later; Telegram's wait is kept", async () => {
    const a = await prompted("A");
    const b = await prompted("B");
    await decide("A", a.actionId, "approve");
    await decide("B", b.actionId, "approve");
    const first = editor((chatId) =>
      chatId === CHAT.A
        ? answer(429, { ok: false, parameters: { retry_after: 600 } }, 600)
        : { provider: "telegram", outcome: "network_error", stage: "after_connect" },
    );
    expect(await run(first)).toEqual({ done: 0, retry: 2, failed: 0, unrecorded: 0 });
    const ea = await edit(a.actionId);
    expect(ea).toMatchObject({ status: "pending", attempt: 1, reason: null });
    expect(ea?.due_in).toBeGreaterThanOrEqual(598);
    const eb = await edit(b.actionId);
    expect(eb?.due_in).toBeGreaterThanOrEqual(28);
    expect(eb?.due_in).toBeLessThanOrEqual(31);

    await lapse();
    const second = editor((chatId) =>
      chatId === CHAT.A ? answer(502, null) : Promise.reject(new Error("socket hang up")),
    );
    expect(await run(second)).toEqual({ done: 0, retry: 2, failed: 0, unrecorded: 0 });
    expect(await edit(a.actionId)).toMatchObject({ status: "pending", attempt: 2 });
    expect(await edit(b.actionId)).toMatchObject({ status: "pending", attempt: 2 });

    await lapse();
    expect(await run(editor(() => edited))).toMatchObject({ done: 2 });
    expect(await edit(a.actionId)).toMatchObject({ status: "done", attempt: 3 });
  });

  it("'not modified' is done; a message that is gone, or any other refusal, is failed and not tried again", async () => {
    const same = await prompted("A");
    const gone = await prompted("A");
    const refused = await prompted("B");
    for (const [k, p] of [
      ["A", same],
      ["A", gone],
      ["B", refused],
    ] as const)
      await decide(k, p.actionId, "reject");
    const replies: Record<string, DeliveryAttempt> = {
      [same.messageId]: answer(400, {
        ok: false,
        description: "Bad Request: message is not modified: specified new message content",
      }),
      [gone.messageId]: answer(400, {
        ok: false,
        description: "Bad Request: message to edit not found",
      }),
      [refused.messageId]: answer(403, { ok: false, description: "Forbidden: bot was blocked" }),
    };
    const send: TelegramEdit = async (chatId, messageId, message) => {
      calls.push({ chatId, messageId, message });
      return replies[messageId] ?? Promise.reject(new Error("unexpected message"));
    };
    expect(await run(send)).toEqual({ done: 1, retry: 0, failed: 2, unrecorded: 0 });
    expect(await edit(same.actionId)).toMatchObject({ status: "done", reason: null });
    expect(await edit(gone.actionId)).toMatchObject({
      status: "failed",
      reason: "message_not_found",
    });
    expect(await edit(refused.actionId)).toMatchObject({ status: "failed", reason: "refused" });
    await lapse();
    expect(await run(send)).toEqual({ done: 0, retry: 0, failed: 0, unrecorded: 0 });
    expect(calls).toHaveLength(3);
  });

  it("an answer that comes after the lease was claimed again is not written: the later attempt owns the row", async () => {
    const a = await prompted("A");
    await decide("A", a.actionId, "approve");
    let reclaimed = 0;
    const slow = editor(async () => {
      await lapse();
      reclaimed = (await claimChatPromptEdits(app, 100)).filter(
        (e) => e.orgId === ten.A.org,
      ).length;
      return edited;
    });
    expect(await run(slow)).toEqual({ done: 0, retry: 0, failed: 0, unrecorded: 1 });
    expect(reclaimed).toBe(1);
    expect(await edit(a.actionId)).toMatchObject({ status: "pending", attempt: 2 });
  });

  it("with no bot token nothing is called and a Telegram edit ends channel_not_available; with one the process's bot calls editMessageText", async () => {
    const a = await prompted("A");
    await decide("A", a.actionId, "approve");
    expect(await run(undefined)).toEqual({ done: 0, retry: 0, failed: 1, unrecorded: 0 });
    expect(await edit(a.actionId)).toMatchObject({
      status: "failed",
      reason: "channel_not_available",
    });

    const TOKEN = "123456789:AAH0bcdefGhIJKlmNoPQRsTUVwxyZ-12345";
    const seen: { url: string; body: Record<string, unknown> }[] = [];
    const fakeFetch = ((url: unknown, init?: { body?: unknown }) => {
      seen.push({ url: String(url), body: JSON.parse(String(init?.body)) as never });
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true, result: { message_id: 5 } }), { status: 200 }),
      );
    }) as typeof fetch;
    const b = await prompted("B");
    await decide("B", b.actionId, "reject");
    const off = chatSendSettings(loadConfig({}), fakeFetch);
    await off.run(app);
    expect(seen).toEqual([]);
    expect(await edit(b.actionId)).toMatchObject({
      status: "failed",
      reason: "channel_not_available",
    });

    const c = await prompted("B");
    await decide("B", c.actionId, "reject");
    const on = chatSendSettings(
      loadConfig({
        LEVYRAIL_TELEGRAM_BOT_TOKEN: TOKEN,
        LEVYRAIL_APP_ORIGIN: "https://dash.example.test",
      }),
      fakeFetch,
    );
    await on.run(app);
    expect(seen.map((s) => s.url)).toEqual([
      `https://api.telegram.org/bot${TOKEN}/editMessageText`,
    ]);
    expect(seen[0]?.body).toMatchObject({
      chat_id: CHAT.B,
      message_id: Number(c.messageId),
      reply_markup: { inline_keyboard: [] },
    });
    expect(await edit(c.actionId)).toMatchObject({ status: "done" });
  });

  // Last on purpose: the marker of an erased org is permanent, and this case erases tenant B.
  it("an erased org's edit is not built from its data and nothing is sent; the other tenant is edited (ADR-010 §2.4)", async () => {
    const a = await prompted("A");
    const b = await prompted("B");
    await decide("A", a.actionId, "approve");
    await decide("B", b.actionId, "approve");
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select erasure_lock($1::uuid)", [ten.B.org]);
      await c.query(
        `with p as (insert into people (id, email) values (gen_random_uuid(), 'gone-e-' || $1 || '@example.test') returning id),
              r as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                    select gen_random_uuid(), p.id, array[$1]::uuid[], $2, 'op', 'asked', '{}'::jsonb from p returning id)
         insert into org_content_erasures (org_id, erased_at, erasure_request_id)
         select $1::uuid, now(), r.id from r`,
        [ten.B.org, "ee".repeat(32)],
      );
      await c.query("commit");
    } finally {
      c.release();
    }
    expect(await run(editor(() => edited))).toEqual({
      done: 1,
      retry: 0,
      failed: 1,
      unrecorded: 0,
    });
    expect(calls.map((x) => x.chatId)).toEqual([CHAT.A]);
    expect(await edit(a.actionId)).toMatchObject({ status: "done" });
    expect(await edit(b.actionId)).toMatchObject({ status: "failed", reason: "content_erased" });
  });
});
