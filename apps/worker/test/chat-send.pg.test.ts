// REAL POSTGRES: the worker's sender of chat deliveries (f2 spec §3, §5 and §8 test 5; hard rule
// 5; C4's condition of #278 7508288095) as the runtime role. Two tenants, each with its own
// private Telegram chat. The provider is a function of the test: nothing leaves the machine.
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import {
  type Db,
  confirmChatIdentity,
  finishChatDelivery,
  listChatIdentities,
  proposeGenericAction,
  installSlackWorkspace,
  redeemChatLinkCode,
  revokeChatIdentity,
  startChatLink,
  withOrg,
  writeNotificationSettings,
} from "@levyrail/db";
import type { DeliveryAttempt, TelegramMessage } from "@levyrail/notify";
import { sql } from "drizzle-orm";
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
import { type TelegramSend, loadConfig, sendChatDeliveries } from "../src/index.js";
import { chatSendSettings } from "../src/main.js";

type K = "A" | "B";
const registry = createRegistry([httpRequestAdapter]);
const HOUR = 3_600_000;
const ORIGIN = "https://app.example.test";
const CHAT = { A: "7001", B: "8001" } as const;
const ok = (id: number): DeliveryAttempt => ({
  provider: "telegram",
  outcome: "response",
  status: 200,
  body: { ok: true, result: { message_id: id } },
});

describePg("the worker sends chat deliveries (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, DelegatedTenant>;
  const agentName = {} as Record<K, string>;
  /** The URL in the payload of each proposed action. */
  const urlOf: Record<string, string> = {};
  let n = 0;
  let calls: { chatId: string; message: TelegramMessage }[] = [];
  /** A provider that records each call and answers with `answer`. */
  const provider =
    (answer: (i: number) => DeliveryAttempt | Promise<DeliveryAttempt>): TelegramSend =>
    async (chatId, message) => {
      calls.push({ chatId, message });
      return answer(calls.length);
    };
  const run = (telegram: TelegramSend | undefined, dashboardOrigin = ORIGIN) =>
    sendChatDeliveries({ db: app, telegram, dashboardOrigin });

  const propose = (k: K, chatButtons = true) => {
    const now = new Date();
    return withOrg(app, ten[k].org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: ten[k].org, agentId: ten[k].agent },
        {
          idempotencyKey: `s-${String(++n)}`,
          type: "http.request",
          payload: {
            method: "POST",
            url: `https://api.example.com/v1/${k}/orders/${String(n)}`,
            summary: `Order for tenant ${k}`,
          },
          estimate: { amount_micros: "1000", currency: "USD" },
          expiresAt: new Date(Math.floor(now.getTime() / 1000) * 1000 + HOUR),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: ten[k].keys[0],
          chatButtons,
        },
        now,
      ),
    ).then((p) => {
      urlOf[p.actionId] = `https://api.example.com/v1/${k}/orders/${String(n)}`;
      return p.actionId;
    });
  };
  const rows = (actionId: string) =>
    queryRows<{
      id: string;
      prompt: string;
      status: string;
      attempt: number;
      reason: string | null;
      ref: string | null;
    }>(
      pgx.admin,
      sql`select d.id, d.prompt_id as prompt, d.status, d.attempt, d.failure_reason as reason,
                 d.provider_message_id as ref
            from chat_deliveries d join approval_prompts p on p.id = d.prompt_id
           where p.action_id = ${actionId}::uuid`,
    );
  const due = (id: string) =>
    pgx.admin.execute(
      sql`update chat_deliveries set next_attempt_at = clock_timestamp() where id = ${id}::uuid`,
    );
  const callbacks = (m: TelegramMessage) =>
    m.reply_markup.inline_keyboard.flat().flatMap((b) => b.callback_data ?? []);
  const links = (m: TelegramMessage) =>
    m.reply_markup.inline_keyboard.flat().flatMap((b) => b.url ?? []);

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const t = await delegatedTenant(pgx, `Cs${k}`, 1_000_000_000n);
      ten[k] = t;
      const [ag] = await queryRows<{ name: string }>(
        pgx.admin,
        sql`select name from action_agents where id = ${t.agent}::uuid`,
      );
      agentName[k] = ag?.name ?? "";
      expect(agentName[k]).not.toBe("");
      const c = hex(`code:${k}`);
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
        expect(await confirmChatIdentity(tx, { userId: t.user, identityId: i?.id ?? "" })).toBe(
          "live",
        );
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
    // Whatever an earlier case left due is closed, so each case sees only its own deliveries.
    await pgx.admin.execute(
      sql`update chat_deliveries set status = 'failed', failure_reason = 'test_reset',
                 finished_at = clock_timestamp()
           where status in ('pending', 'retry')`,
    );
  });

  it("sends each tenant its own action, to its own chat, once, and stores the message id", async () => {
    const a = await propose("A");
    const b = await propose("B");
    expect(await run(provider((i) => ok(100 + i)))).toEqual({
      sent: 2,
      retry: 0,
      unknown: 0,
      failed: 0,
      unrecorded: 0,
    });
    expect(calls.map((c) => c.chatId).sort()).toEqual([CHAT.A, CHAT.B]);
    for (const [k, actionId, other] of [
      ["A", a, b],
      ["B", b, a],
    ] as const) {
      const call = calls.find((c) => c.chatId === CHAT[k]);
      const [row] = await rows(actionId);
      if (call === undefined || row === undefined) throw new Error("missing call or row");
      expect(call.message.text).toContain(`https://api.example.com/v1/${k}/orders/`);
      expect(call.message.text).toContain(agentName[k]);
      expect(call.message.text).toContain(`Order for tenant ${k}`);
      expect(call.message.text).not.toContain(`/v1/${k === "A" ? "B" : "A"}/`);
      expect(links(call.message)).toEqual([`${ORIGIN}/actions/${actionId}`]);
      expect(JSON.stringify(call.message)).not.toContain(other);
      expect(callbacks(call.message)).toHaveLength(2);
      for (const data of callbacks(call.message)) expect(data).toContain(row.prompt);
      expect(call.message.link_preview_options).toEqual({ is_disabled: true });
      expect(row).toMatchObject({ status: "sent", attempt: 1, reason: null });
      expect(row.ref).toBe(String(100 + calls.indexOf(call) + 1));
    }
    // Nothing is due any more: a second run calls nobody.
    expect((await run(provider(() => ok(1)))).sent).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("a prompt proposed without buttons is sent without them, whatever the payload allows", async () => {
    const a = await propose("A", false);
    await run(provider(() => ok(1)));
    expect(calls).toHaveLength(1);
    const m = calls[0]?.message;
    if (m === undefined) throw new Error("no call");
    expect(callbacks(m)).toEqual([]);
    expect(links(m)).toEqual([`${ORIGIN}/actions/${a}`]);
    expect(m.text).toContain("no buttons here");
    // The text is of this action, not of another action of the same org.
    expect(m.text).toContain(`<code>${urlOf[a] ?? ""}</code>`);
  });

  it("is sent again only when the provider says nothing was sent (429, never connected)", async () => {
    const a = await propose("A");
    const b = await propose("B");
    const refusals: Record<string, DeliveryAttempt> = {
      [CHAT.A]: {
        provider: "telegram",
        outcome: "response",
        status: 429,
        body: { ok: false },
        retryAfterSeconds: 600,
      },
      [CHAT.B]: { provider: "telegram", outcome: "network_error", stage: "connect" },
    };
    const first: TelegramSend = (chatId, message) => {
      calls.push({ chatId, message });
      const r = refusals[chatId];
      return r === undefined ? Promise.reject(new Error("unexpected chat")) : Promise.resolve(r);
    };
    expect(await run(first)).toMatchObject({ retry: 2, sent: 0, unknown: 0 });
    const [ra] = await rows(a);
    const [rb] = await rows(b);
    expect(ra).toMatchObject({ status: "retry", attempt: 1, reason: "rate_limited", ref: null });
    expect(rb).toMatchObject({ status: "retry", attempt: 1, reason: "not_connected", ref: null });
    // Telegram's own wait is kept when it is longer than the first back-off (30 s).
    const [w] = await queryRows<{ wait: number }>(
      pgx.admin,
      sql`select round(extract(epoch from next_attempt_at - clock_timestamp()))::int as wait
            from chat_deliveries where id = ${ra?.id ?? ""}::uuid`,
    );
    expect(w?.wait).toBeGreaterThan(500);
    // Not due yet: nobody is called.
    await run(provider(() => ok(1)));
    expect(calls).toHaveLength(2);
    await due(ra?.id ?? "");
    await due(rb?.id ?? "");
    expect(await run(provider((i) => ok(i)))).toMatchObject({ sent: 2, retry: 0 });
    expect(calls).toHaveLength(4);
    expect((await rows(a))[0]).toMatchObject({ status: "sent", attempt: 2 });
    expect((await rows(b))[0]).toMatchObject({ status: "sent", attempt: 2 });
  });

  it("a send whose fate is not known is never sent again (timeout, cut answer, 5xx, a throw, an unreadable 200)", async () => {
    const fates: (() => DeliveryAttempt)[] = [
      () => ({ provider: "telegram", outcome: "network_error", stage: "after_connect" }),
      () => ({ provider: "telegram", outcome: "response", status: 502, body: null }),
      () => {
        throw new Error("socket hang up");
      },
      () => ({ provider: "telegram", outcome: "response", status: 200, body: { ok: true } }),
    ];
    const reasons = ["no_answer", "server_error", "no_answer", "unreadable_answer"];
    for (const [i, fate] of fates.entries()) {
      calls = [];
      const k: K = i % 2 === 0 ? "A" : "B";
      const actionId = await propose(k);
      expect(await run(provider(fate))).toMatchObject({ unknown: 1, retry: 0, sent: 0 });
      expect(calls).toHaveLength(1);
      const [row] = await rows(actionId);
      expect(row).toMatchObject({ status: "unknown", attempt: 1, reason: reasons[i], ref: null });
      // The owner cannot make it due again, and no later run calls the provider for it.
      await expect(due(row?.id ?? "")).rejects.toThrow();
      expect(await run(provider(() => ok(1)))).toMatchObject({ sent: 0 });
      expect(calls).toHaveLength(1);
      expect((await rows(actionId))[0]).toMatchObject({ status: "unknown", attempt: 1 });
    }
  });

  it("a refusal of the provider ends the delivery; one bad delivery does not stop the next", async () => {
    const a = await propose("A");
    const b = await propose("B");
    const send = provider(() =>
      calls.at(-1)?.chatId === CHAT.A
        ? { provider: "telegram", outcome: "response", status: 403, body: { ok: false } }
        : ok(9),
    );
    expect(await run(send)).toMatchObject({ failed: 1, sent: 1 });
    expect((await rows(a))[0]).toMatchObject({ status: "failed", reason: "refused" });
    expect((await rows(b))[0]).toMatchObject({ status: "sent", ref: "9" });
  });

  it("a verdict that cannot be written does not stop the next delivery", async () => {
    const a = await propose("A");
    const b = await propose("B");
    // The first write of a verdict fails (the claim is the first `execute`, this the second).
    let executes = 0;
    const flaky = new Proxy(app, {
      get(target, prop, receiver) {
        if (prop !== "execute") return Reflect.get(target, prop, receiver) as unknown;
        return (...args: Parameters<Db["execute"]>) => {
          executes += 1;
          if (executes === 2) return Promise.reject(new Error("connection lost"));
          return target.execute(...args);
        };
      },
    });
    const report = await sendChatDeliveries({
      db: flaky,
      telegram: provider((i) => ok(i)),
      dashboardOrigin: ORIGIN,
    });
    expect(report).toEqual({ sent: 1, retry: 0, unknown: 0, failed: 0, unrecorded: 1 });
    expect(calls).toHaveLength(2);
    const all = [...(await rows(a)), ...(await rows(b))];
    expect(all.map((r) => r.status).sort()).toEqual(["sent", "unknown"]);
    expect(all.find((r) => r.status === "unknown")).toMatchObject({
      attempt: 1,
      reason: "no_answer_recorded",
      ref: null,
    });
    // The row whose answer was lost is not sent again.
    expect((await run(provider(() => ok(1)))).sent).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("a stop in the middle of a pass: what was not tried goes back and is sent later, the rest once", async () => {
    const ids = [await propose("A"), await propose("B"), await propose("A"), await propose("B")];
    let stop = false;
    const report = await sendChatDeliveries({
      db: app,
      telegram: provider(() => {
        stop = true; // the worker is told to stop while the provider hangs
        return { provider: "telegram", outcome: "network_error", stage: "after_connect" };
      }),
      dashboardOrigin: ORIGIN,
      stopped: () => stop,
    });
    expect(calls).toHaveLength(1);
    expect(report).toEqual({ sent: 0, retry: 3, unknown: 1, failed: 0, unrecorded: 0 });
    const all = (await Promise.all(ids.map(rows))).flat();
    const back = all.filter((r) => r.status === "retry");
    expect(back.map((r) => r.reason)).toEqual(Array(3).fill("not_attempted"));
    // The next worker sends those three, and never the one whose fate is not known (hard rule 5).
    for (const r of back) await due(r.id);
    expect(await run(provider((i) => ok(i)))).toMatchObject({ sent: 3, unknown: 0 });
    expect(calls).toHaveLength(4);
    const after = (await Promise.all(ids.map(rows))).flat();
    expect(after.map((r) => r.status).sort()).toEqual(["sent", "sent", "sent", "unknown"]);
  });

  it("stopped before the pass: nothing is claimed", async () => {
    const id = await propose("A");
    const stopped = () => true;
    const deps = { db: app, telegram: provider((i) => ok(i)), dashboardOrigin: ORIGIN, stopped };
    expect(await sendChatDeliveries(deps)).toMatchObject({ sent: 0, retry: 0 });
    expect(await rows(id)).toMatchObject([{ status: "pending", attempt: 0 }]);
    expect((await run(provider((i) => ok(i)))).sent).toBe(1);
  });

  it("a Slack prompt has no sender yet: it ends channel_not_available, Telegram still goes", async () => {
    const c = hex("code:slack");
    await withOrg(app, ten.B.org, (tx) =>
      startChatLink(tx, { userId: ten.B.user, provider: "slack", codeHmac: c, ttlSeconds: 600 }),
    );
    // Migration 0088 (f2 §6, #947): a Slack account links only inside its org's installation.
    await installSlackWorkspace(app, ten.B.org, {
      id: crypto.randomUUID(),
      userId: ten.B.user,
      teamId: "T0SLACKB",
      sealed: { keyId: "k1", nonce: new Uint8Array(12), ciphertext: new Uint8Array(40) },
    });
    await redeemChatLinkCode(app, {
      provider: "slack",
      externalId: "T0SLACKB:U0SLACKB01",
      destination: "D0SLACKB01",
      destinationLabel: "@slack-b",
      codeHmac: c,
    });
    const slackId = await withOrg(app, ten.B.org, async (tx) => {
      const mine = await listChatIdentities(tx, { userId: ten.B.user });
      const id = mine.find((i) => i.provider === "slack")?.id ?? "";
      expect(await confirmChatIdentity(tx, { userId: ten.B.user, identityId: id })).toBe("live");
      return id;
    });
    try {
      await run(provider(() => ok(3)));
      const b = await propose("B");
      expect(await run(provider(() => ok(3)))).toMatchObject({ sent: 1, failed: 1 });
      expect(calls.map((x) => x.chatId)).toEqual([CHAT.B]);
      const byStatus = (await rows(b)).map((r) => `${r.status}:${r.reason ?? ""}`).sort();
      expect(byStatus).toEqual(["failed:channel_not_available", "sent:"]);
    } finally {
      await withOrg(app, ten.B.org, (tx) =>
        revokeChatIdentity(tx, { userId: ten.B.user, identityId: slackId }),
      );
    }
  });

  it("without a bot the delivery ends channel_not_available and nobody is called", async () => {
    const a = await propose("A");
    expect(await run(undefined)).toMatchObject({ failed: 1, sent: 0 });
    expect((await rows(a))[0]).toMatchObject({
      status: "failed",
      attempt: 1,
      reason: "channel_not_available",
    });
  });

  it("a message that cannot be built is never sent: it is tried again later, not marked sent", async () => {
    const a = await propose("A");
    // Not https: the renderer refuses the dashboard link.
    expect(
      await run(
        provider(() => ok(1)),
        "http://app.example.test",
      ),
    ).toMatchObject({ retry: 1 });
    expect(calls).toEqual([]);
    expect((await rows(a))[0]).toMatchObject({ status: "retry", reason: "not_attempted" });
  });

  it("a verdict that is not written leaves the row as the claim left it", async () => {
    const a = await propose("A");
    // Something else finishes the row while the call is in flight.
    const send: TelegramSend = async () => {
      const [row] = await rows(a);
      await finishChatDelivery(app, {
        deliveryId: row?.id ?? "",
        attempt: 1,
        verdict: { result: "unknown", reason: "no_answer" },
      });
      return ok(5);
    };
    expect(await run(send)).toEqual({ sent: 0, retry: 0, unknown: 0, failed: 0, unrecorded: 1 });
    expect((await rows(a))[0]).toMatchObject({ status: "unknown", reason: "no_answer", ref: null });
  });

  it("the process's own settings: with a token the bot of the environment sends and the link is the configured origin; without one nothing is called", async () => {
    const TOKEN = "123456789:AAH0bcdefGhIJKlmNoPQRsTUVwxyZ-12345";
    const seen: {
      url: string;
      body: { chat_id: string; reply_markup: TelegramMessage["reply_markup"] };
    }[] = [];
    const fakeFetch = ((url: unknown, init?: { body?: unknown }) => {
      seen.push({ url: String(url), body: JSON.parse(String(init?.body)) as never });
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true, result: { message_id: 900 + seen.length } }), {
          status: 200,
        }),
      );
    }) as typeof fetch;
    const a = await propose("A");
    const b = await propose("B");
    const on = chatSendSettings(
      loadConfig({
        LEVYRAIL_TELEGRAM_BOT_TOKEN: TOKEN,
        LEVYRAIL_APP_ORIGIN: "https://dash.example.test",
      }),
      fakeFetch,
    );
    expect(await on.run(app)).toEqual({ sent: 2, retry: 0, unknown: 0, failed: 0, unrecorded: 0 });
    expect(seen.map((c) => c.url)).toEqual(
      Array(2).fill(`https://api.telegram.org/bot${TOKEN}/sendMessage`),
    );
    expect(seen.map((c) => c.body.chat_id).sort()).toEqual([CHAT.A, CHAT.B]);
    for (const [k, id] of [
      ["A", a],
      ["B", b],
    ] as const) {
      const call = seen.find((c) => c.body.chat_id === CHAT[k]);
      const urls = (call?.body.reply_markup.inline_keyboard ?? [])
        .flat()
        .flatMap((x) => x.url ?? []);
      expect(urls).toEqual([`https://dash.example.test/actions/${id}`]);
      expect((await rows(id)).map((r) => r.status)).toEqual(["sent"]);
    }

    seen.length = 0;
    const c = await propose("A");
    const off = chatSendSettings(loadConfig({}), fakeFetch);
    expect(await off.run(app)).toEqual({ sent: 0, retry: 0, unknown: 0, failed: 1, unrecorded: 0 });
    expect(seen).toEqual([]);
    expect((await rows(c)).map((r) => [r.status, r.reason])).toEqual([
      ["failed", "channel_not_available"],
    ]);
  });
  // Last on purpose: the marker of an erased org is permanent, and this case erases tenant B.
  it("an erased org's prompt is never built from its content: it ends unrenderable, nothing is sent, the other tenant is unaffected (ADR-010 §2.4)", async () => {
    const a = await propose("A");
    const b = await propose("B");
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select erasure_lock($1::uuid)", [ten.B.org]);
      await c.query(
        `with p as (insert into people (id, email) values (gen_random_uuid(), 'gone-' || $1 || '@example.test') returning id),
              r as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                    select gen_random_uuid(), p.id, array[$1]::uuid[], $2, 'op', 'asked', '{}'::jsonb from p returning id)
         insert into org_content_erasures (org_id, erased_at, erasure_request_id)
         select $1::uuid, now(), r.id from r`,
        [ten.B.org, "ef".repeat(32)],
      );
      await c.query("commit");
    } finally {
      c.release();
    }
    expect(await run(provider(() => ok(1)))).toMatchObject({ sent: 1, failed: 1 });
    expect(calls.map((x) => x.chatId)).toEqual([CHAT.A]);
    expect((await rows(a))[0]).toMatchObject({ status: "sent" });
    expect((await rows(b))[0]).toMatchObject({ status: "failed", reason: "unrenderable" });
  });
});
