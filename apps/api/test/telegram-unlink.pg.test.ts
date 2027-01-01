// REAL POSTGRES, migration 0207 (f2 spec §2 step 5): `/unlink` in the private chat with the bot
// revokes the pending and live links of the sending account, in whatever org, and of no other
// account; the answer is the same words whether there was a link or not. Two tenants.
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import {
  approvalPrompts,
  confirmChatIdentity,
  listChatIdentities,
  proposeGenericAction,
  redeemChatLinkCode,
  releaseChatIdentity,
  startChatLink,
  withOrg,
  writeNotificationSettings,
} from "@levyrail/db";
import { PRESS_ANSWERS } from "@levyrail/notify";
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
  expectDbError,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { createApp } from "../src/index.js";
import { TELEGRAM_TEXT } from "../src/routes/telegram-webhook.js";
import { PEPPER } from "./actions-harness.js";

const HOOK = "telegram-webhook-secret-0123456789";
const HOUR = 3_600_000;
type K = "A" | "B";

describePg("Telegram webhook, /unlink (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  const ten = {} as Record<K, DelegatedTenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      chat: { codeKey: new Uint8Array(32).fill(5) },
      telegram: { webhookSecret: HOOK },
    });
    for (const k of ["A", "B"] as const) {
      ten[k] = await delegatedTenant(pgx, `Unlink${k}`, 1_000_000n);
      await withOrg(pgx.app, ten[k].org, (tx) =>
        writeNotificationSettings(tx, {
          userId: ten[k].user,
          chatEnabled: true,
          chatCeiling: null,
          destinations: [],
        }),
      );
    }
  });
  beforeEach(async () => {
    await pgx.admin.execute(
      sql`update chat_identities set state = 'revoked', revoked_at = now() where state <> 'revoked'`,
    );
  });
  afterAll(async () => {
    await pgx.close();
  });

  const identities = (k: K) =>
    withOrg(pgx.app, ten[k].org, (tx) => listChatIdentities(tx, { userId: ten[k].user }));
  const states = async (k: K, account: number) =>
    (await identities(k)).filter((i) => i.destination === String(account)).map((i) => i.state);
  const confirm = (k: K, identityId: string) =>
    withOrg(pgx.app, ten[k].org, (tx) =>
      confirmChatIdentity(tx, { userId: ten[k].user, identityId }),
    );
  /** Links `account` to the user of tenant k; `live` also confirms it. Returns the identity. */
  const link = async (k: K, account: number, state: "pending" | "live") => {
    const codeHmac = hex(`unlink:${String(++n)}`);
    await withOrg(pgx.app, ten[k].org, (tx) =>
      startChatLink(tx, { userId: ten[k].user, provider: "telegram", codeHmac, ttlSeconds: 600 }),
    );
    const externalId = String(account);
    expect(
      await redeemChatLinkCode(pgx.app, {
        provider: "telegram",
        externalId,
        destination: externalId,
        destinationLabel: "@h",
        codeHmac,
      }),
    ).toBe("pending");
    const id = (await identities(k)).find((i) => i.state === "pending")?.id ?? "";
    if (state === "live") expect(await confirm(k, id)).toBe("live");
    return id;
  };
  const hook = async (body: unknown, secret = HOOK) => {
    const r = await app.request("/internal/chat/telegram", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": secret },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    return { status: r.status, body: text === "" ? null : (JSON.parse(text) as unknown) };
  };
  const say = (
    text: string,
    from: number,
    o: { chat?: number; type?: string; bot?: boolean; ageS?: unknown } = {},
  ) => ({
    update_id: ++n,
    message: {
      message_id: 1,
      date:
        typeof o.ageS === "string"
          ? o.ageS
          : Math.floor(Date.now() / 1000) - (typeof o.ageS === "number" ? o.ageS : 0),
      from: { id: from, is_bot: o.bot ?? false, first_name: "Ann" },
      chat: { id: o.chat ?? from, type: o.type ?? "private" },
      text,
    },
  });
  const unlinked = (account: number) => ({
    status: 200,
    body: {
      method: "sendMessage",
      chat_id: account,
      text: TELEGRAM_TEXT.unlinked,
      link_preview_options: { is_disabled: true },
    },
  });

  it("revokes the sender's live and pending links in both orgs, and no other account's", async () => {
    await link("A", 501, "live");
    const inB = await link("B", 501, "pending");
    await link("B", 502, "live");
    expect(await hook(say("/unlink", 501))).toEqual(unlinked(501));
    expect(await states("A", 501)).toEqual(["revoked"]);
    expect(await states("B", 501)).toEqual(["revoked"]);
    expect(await states("B", 502)).toEqual(["live"]);
    // The pending one can no longer be confirmed, and the account is free to link again.
    expect(await confirm("B", inB)).toBe("not_found");
    await link("A", 501, "live");
  });

  it("answers the same words when there is no link, and to a second /unlink", async () => {
    await link("A", 511, "live");
    const first = await hook(say("/unlink@LevyrailBot", 511));
    const at = (await identities("A")).find((i) => i.destination === "511")?.revokedAt;
    expect(first).toEqual(unlinked(511));
    expect(await hook(say("/unlink", 511))).toEqual(first);
    expect((await identities("A")).find((i) => i.destination === "511")?.revokedAt).toEqual(at);
    expect(await hook(say("/unlink", 599))).toEqual(unlinked(599));
  });

  it("the account is the sender, never the text; only in its private chat, with the secret", async () => {
    await link("A", 521, "live");
    await link("B", 522, "live");
    // Words after the command name nobody: the sender's own link goes, 522's stays.
    expect(await hook(say("/unlink 522", 521))).toEqual(unlinked(521));
    expect(await states("A", 521)).toEqual(["revoked"]);
    for (const u of [
      say("/unlink", 522, { type: "group", chat: -522 }),
      say("/unlink", 522, { chat: 523 }),
      say("/unlink", 522, { bot: true }),
      say("/unlinked", 522),
      say("please /unlink", 522),
    ])
      expect(await hook(u)).toEqual({ status: 200, body: null });
    expect((await hook(say("/unlink", 522), "wrong")).status).toBe(401);
    expect(await states("B", 522)).toEqual(["live"]);
  });

  it("a redelivered old /unlink does not release a link made since", async () => {
    await link("A", 551, "live");
    for (const ageS of [301, 86_400, "now"])
      expect(await hook(say("/unlink", 551, { ageS }))).toEqual({ status: 200, body: null });
    expect(await states("A", 551)).toEqual(["live"]);
    expect(await hook(say("/unlink", 551, { ageS: 240 }))).toEqual(unlinked(551));
    expect(await states("A", 551)).toEqual(["revoked"]);
  });

  it("an open prompt of the released link no longer decides", async () => {
    await link("A", 531, "live");
    const now = new Date();
    const { actionId } = await withOrg(pgx.app, ten.A.org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: ten.A.org, agentId: ten.A.agent },
        {
          idempotencyKey: `u-${String(++n)}`,
          type: "http.request",
          payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "Order" },
          estimate: { amount_micros: "1000", currency: "USD" },
          expiresAt: new Date(Math.floor(now.getTime() / 1000) * 1000 + HOUR),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry: createRegistry([httpRequestAdapter]),
          refuseUnderKillSwitch: true,
          apiKeyId: ten.A.keys[0],
          chatButtons: true,
        },
        now,
      ),
    );
    const [prompt] = await pgx.admin
      .select()
      .from(approvalPrompts)
      .where(sql`${approvalPrompts.actionId} = ${actionId}`);
    if (prompt === undefined) throw new Error("no prompt");
    await hook(say("/unlink", 531));
    const press = await hook({
      update_id: ++n,
      callback_query: {
        id: "q1",
        from: { id: 531, is_bot: false },
        data: `lr:a:${prompt.id}`,
      },
    });
    expect(press.body).toMatchObject({ text: PRESS_ANSWERS.not_allowed });
    expect(
      await queryRows(
        pgx.admin,
        sql`select authorization_status as s from actions where id = ${actionId}::uuid`,
      ),
    ).toEqual([{ s: "PENDING" }]);
  });

  it("a confirmation under way is waited for and then released too", async () => {
    const id = await link("A", 541, "pending");
    let released: Promise<void> | undefined;
    await withOrg(pgx.app, ten.A.org, async (tx) => {
      expect(await confirmChatIdentity(tx, { userId: ten.A.user, identityId: id })).toBe("live");
      released = releaseChatIdentity(pgx.app, { provider: "telegram", externalId: "541" });
      // Until the release waits for the row held here (or, if it wrongly did not, has ended).
      const waiting = async () =>
        (
          await queryRows(
            pgx.admin,
            sql`select 1 from pg_stat_activity where datname = current_database()
                 and wait_event_type = 'Lock' and query like '%release_chat_identity%'`,
          )
        ).length > 0;
      for (let i = 0; i < 100 && !(await waiting()); i++)
        await new Promise((r) => setTimeout(r, 20));
      expect(await waiting()).toBe(true);
    });
    await released;
    expect(await states("A", 541)).toEqual(["revoked"]);
  });

  it("is the tenant role's only", async () => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("set role levyrail_auth");
      await expect(c.query("select release_chat_identity('telegram', '1')")).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await c.query("reset role");
      c.release();
    }
  });

  it("is refused in a session that acts for an organization, and releases nothing", async () => {
    await link("B", 551, "live");
    const before = await states("B", 551);
    expect(before).toHaveLength(1);
    await expectDbError(
      withOrg(pgx.app, ten.A.org, (tx) =>
        tx.execute(sql`select release_chat_identity('telegram', '551')`),
      ),
      /acts for no organization/,
    );
    expect(await states("B", 551)).toEqual(before);
  });
});
