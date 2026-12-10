// REAL POSTGRES, F2 spec §2, §4, §6 and §8: `POST /internal/chat/slack`. Two tenants (A, B), each
// with its own Slack installation (different workspaces) and its own site. What is proved: the
// signature over the raw body and its 5-minute window gate everything (401, nothing written, no
// challenge answered, no press decided); a code sent in a direct message to the app links `<team>:<user>` with that
// direct message as the destination, only inside the code's org's own workspace; a press decides
// as the person the signed payload names, in the org `resolve_chat_press` finds, never the body's;
// B's workspace cannot press A's prompt; a second press or a replayed request answers the first
// outcome; Slack's own retries do nothing.
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import {
  approvalPrompts,
  approvals,
  confirmChatIdentity,
  installSlackWorkspace,
  listChatIdentities,
  proposeGenericAction,
  redeemChatLinkCode,
  startChatLink,
  withOrg,
  writeNotificationSettings,
} from "@levyrail/db";
import { PRESS_ANSWERS, SLACK_ACTION_IDS, signSlackBody } from "@levyrail/notify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
import { chatCodeHmac, newChatLinkCode } from "../src/routes/chat-code.js";
import { slackSigningSecretOf } from "../src/routes/slack-webhook.js";
import { PEPPER } from "./actions-harness.js";

const SIGN = "8f742231b10e8888abcd99yyyzzz85a5";
const KEY = new Uint8Array(32).fill(5);
const PATH = "/internal/chat/slack";
const HOUR = 3_600_000;
const registry = createRegistry([httpRequestAdapter]);
const TEAM = { A: "T0SLACKA", B: "T0SLACKB" } as const;
type K = "A" | "B";

describe("the Slack signing secret from the environment", () => {
  const chat = { LEVYRAIL_CHAT_CODE_KEY: "x".repeat(44) };
  it("is absent when unset, checked when set, and needs the chat key", () => {
    expect(slackSigningSecretOf({ ...chat }, [])).toBeNull();
    expect(slackSigningSecretOf({ ...chat, LEVYRAIL_SLACK_SIGNING_SECRET: SIGN }, [])).toBe(SIGN);
    for (const bad of ["", "short", `${SIGN} `, "é".repeat(40)])
      expect(() =>
        slackSigningSecretOf({ ...chat, LEVYRAIL_SLACK_SIGNING_SECRET: bad }, []),
      ).toThrow(/LEVYRAIL_SLACK_SIGNING_SECRET/);
    expect(() => slackSigningSecretOf({ ...chat, LEVYRAIL_SLACK_SIGNING_SECRET: SIGN }, [SIGN])).toThrow(/differ/); // prettier-ignore
    expect(() => slackSigningSecretOf({ LEVYRAIL_SLACK_SIGNING_SECRET: SIGN }, [])).toThrow(/LEVYRAIL_CHAT_CODE_KEY/); // prettier-ignore
  });
  it("leaves the route unregistered when absent", async () => {
    const off = createApp({ db: {} as never, apiKey: { pepper: PEPPER }, chat: { codeKey: KEY } });
    expect((await off.request(PATH, { method: "POST", body: "{}" })).status).toBe(404);
  });
});

describePg("Slack webhook: signature, link and press (F2 §2, §4, §6, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  const ten = {} as Record<K, DelegatedTenant>;
  /** Each tenant's Slack person, linked and live for the presses (in `beforeAll`). */
  const person = { A: "U0ANNA01", B: "U0BOBB01" } as const;
  /** What the route posted to Slack's `response_url`. */
  const posted: { url: string; body: unknown }[] = [];
  let n = 0;

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const post = (
    raw: string,
    o: { ts?: number; sig?: string | null; secret?: string; retry?: boolean; form?: boolean } = {},
  ) => {
    const ts = String(o.ts ?? nowSeconds());
    const sig = o.sig === undefined ? signSlackBody(o.secret ?? SIGN, ts, raw) : o.sig;
    return app.request(PATH, {
      method: "POST",
      headers: {
        "Content-Type": o.form === true ? "application/x-www-form-urlencoded" : "application/json",
        "X-Slack-Request-Timestamp": ts,
        ...(sig === null ? {} : { "X-Slack-Signature": sig }),
        ...(o.retry === true ? { "X-Slack-Retry-Num": "1", "X-Slack-Retry-Reason": "http_timeout" } : {}), // prettier-ignore
      },
      body: raw,
    });
  };
  /** Everything a request could write. */
  const written = async () =>
    (
      await admin<Record<string, number>>(sql`select
        (select count(*) from chat_identities)::int as identities,
        (select count(*) from chat_link_codes where used_at is not null)::int as used,
        (select coalesce(sum(wrong), 0) from chat_link_throttle)::int as wrong,
        (select count(*) from approvals)::int as approvals,
        (select count(*) from approval_prompts where used_at is not null)::int as prompts,
        (select coalesce(sum(refused), 0) from chat_press_refusals)::int as refused`)
    )[0];
  const code = async (k: K) => {
    const c = newChatLinkCode();
    await withOrg(pgx.app, ten[k].org, (tx) =>
      startChatLink(tx, {
        userId: ten[k].user,
        provider: "slack",
        codeHmac: chatCodeHmac(KEY, c),
        ttlSeconds: 600,
      }),
    );
    return c;
  };
  const dm = () => `D0DM${String(++n).padStart(6, "0")}`;
  /** A message event: a person writes `text` in the app's direct message. */
  const message = (
    team: string,
    user: string,
    text: string,
    e: Record<string, unknown> = {},
  ): string =>
    JSON.stringify({
      token: "unused",
      team_id: team,
      api_app_id: "A0APP",
      type: "event_callback",
      event_id: `Ev${String(++n)}`,
      event_time: nowSeconds(),
      event: {
        type: "message",
        channel_type: "im",
        channel: dm(),
        user,
        team,
        text,
        ts: `${String(nowSeconds())}.000100`,
        ...e,
      },
    });
  /** The Slack identities of tenant k other than its press person, as the database holds them. */
  const linked = (k: K) =>
    admin<{ external_id: string; destination: string; state: string }>(
      sql`select external_id, destination, state from chat_identities
           where org_id = ${ten[k].org}::uuid and provider = 'slack'
             and external_id <> ${`${TEAM[k]}:${person[k]}`} order by linked_at`,
    );
  /** A press of a button by `user` of `team`: Slack's form-encoded interactivity payload. */
  const pressBody = (
    team: string,
    user: string,
    promptId: string,
    d: "approve" | "reject",
    o: { home?: string } = {},
  ) =>
    new URLSearchParams({
      payload: JSON.stringify({
        type: "block_actions",
        team: { id: team, domain: "w" },
        user: { id: user, team_id: o.home ?? team },
        api_app_id: "A0APP",
        trigger_id: `1.2.${String(++n)}`,
        response_url: `https://hooks.slack.com/actions/${team}/${String(n)}/x`,
        channel: { id: "D0DM999999" },
        actions: [{ type: "button", action_id: SLACK_ACTION_IDS[d], value: promptId }],
      }),
    }).toString();
  /** The answer posted for a press: the key of PRESS_ANSWERS, or undefined if nothing was posted. */
  const press = async (raw: string, o: { retry?: boolean } = {}) => {
    const before = posted.length;
    const r = await post(raw, { form: true, ...o });
    expect(r.status).toBe(200);
    const sent = posted.slice(before);
    expect(sent.length).toBeLessThanOrEqual(1);
    const text = (sent[0]?.body as { text?: string } | undefined)?.text;
    if (sent[0] !== undefined)
      expect(sent[0].body).toMatchObject({ response_type: "ephemeral", replace_original: false });
    return Object.entries(PRESS_ANSWERS).find(([, t]) => t === text)?.[0];
  };
  const offered = async (k: K) => {
    const now = new Date();
    const action = await withOrg(pgx.app, ten[k].org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: ten[k].org, agentId: ten[k].agent },
        {
          idempotencyKey: `sp-${String(++n)}`,
          type: "http.request",
          payload: {
            method: "POST",
            url: `https://api.example.com/o/${String(n)}`,
            summary: "Order",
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
    ).then((p) => p.actionId);
    const [p] = await pgx.admin
      .select()
      .from(approvalPrompts)
      .where(
        sql`${approvalPrompts.actionId} = ${action} and ${approvalPrompts.provider} = 'slack'`,
      );
    if (p === undefined) throw new Error("no Slack prompt");
    return { action, prompt: p.id };
  };
  const decisions = async (actionId: string) =>
    (
      await pgx.admin
        .select()
        .from(approvals)
        .where(sql`${approvals.actionId} = ${actionId}`)
    ).map((a) => ({ decision: a.decision, user: a.approverUserId }));

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      chat: { codeKey: KEY },
      slack: {
        signingSecret: SIGN,
        respond: (url, body) => {
          posted.push({ url, body });
          return Promise.resolve();
        },
      },
    });
    for (const k of ["A", "B"] as const) {
      ten[k] = await delegatedTenant(pgx, `Slk${k}`, 1_000_000_000n);
      expect(
        await installSlackWorkspace(pgx.app, ten[k].org, {
          id: crypto.randomUUID(),
          userId: ten[k].user,
          teamId: TEAM[k],
          sealed: { keyId: "k1", nonce: new Uint8Array(12), ciphertext: new Uint8Array(40) },
        }),
      ).toBe("installed");
      const c = await code(k);
      expect(
        await redeemChatLinkCode(pgx.app, {
          provider: "slack",
          externalId: `${TEAM[k]}:${person[k]}`,
          destination: dm(),
          destinationLabel: "press person",
          codeHmac: chatCodeHmac(KEY, c),
        }),
      ).toBe("pending");
      const userId = ten[k].user;
      const [mine] = await withOrg(pgx.app, ten[k].org, (tx) => listChatIdentities(tx, { userId }));
      expect(
        await withOrg(pgx.app, ten[k].org, (tx) =>
          confirmChatIdentity(tx, { userId, identityId: mine?.id ?? "" }),
        ),
      ).toBe("live");
      await withOrg(pgx.app, ten[k].org, (tx) =>
        writeNotificationSettings(tx, {
          userId,
          chatEnabled: true,
          chatCeiling: null,
          destinations: [],
        }),
      );
    }
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    await pgx.admin.execute(sql`delete from chat_link_throttle`);
  });

  it("a missing, wrong, old, future or foreign signature is 401: nothing written, no challenge", async () => {
    const c = await code("A");
    const link = message(TEAM.A, person.A, c);
    const o = await offered("A");
    const pressed = pressBody(TEAM.A, person.A, o.prompt, "approve");
    const challenge = JSON.stringify({ type: "url_verification", challenge: "ch-123", token: "t" });
    const before = await written();
    // `now` is read once, the requests go out over several seconds on a slow runner: the old and
    // future cases sit well outside the five-minute window and the inside cases well inside it. The
    // exact edge (300 s accepted, 301 s refused) is pinned in packages/notify/test/verify.test.ts.
    const now = nowSeconds();
    for (const raw of [link, challenge, pressed]) {
      const sig = signSlackBody(SIGN, String(now), raw);
      const bad = [
        post(raw, { sig: null }),
        post(raw, { sig: "v0=" + "0".repeat(64) }),
        post(raw, { sig: sig.toUpperCase() }),
        post(raw, { secret: "another-signing-secret-000000000" }),
        post(raw, { ts: now - 360 }),
        post(raw, { ts: now + 360 }),
        // Signed for one body, sent with another.
        post(`${raw} `, { sig, ts: now }),
        app.request(PATH, { method: "POST", headers: { "X-Slack-Signature": sig }, body: raw }),
      ];
      for (const pending of bad) {
        const r = await pending;
        expect(r.status).toBe(401);
        expect(await r.text()).not.toContain("ch-123");
      }
    }
    // A body over the bound is not read, so it is never verified.
    expect((await post(JSON.stringify({ type: "url_verification", challenge: "x".repeat(70_000) }))).status).toBe(401); // prettier-ignore
    expect(await written()).toEqual(before);
    expect(posted).toEqual([]);
    // Inside the window, either side, the same requests pass.
    const ok = await post(challenge, { ts: now - 270 });
    expect([ok.status, await ok.json()]).toEqual([200, { challenge: "ch-123" }]);
    expect((await post(challenge, { ts: now + 270 })).status).toBe(200);
  });

  it("a code sent to the app's direct message links <team>:<user> with that conversation, in its own org", async () => {
    const c = await code("A");
    const raw = message(TEAM.A, "U0LINKA1", ` ${c.toLowerCase()} `);
    const channel = (JSON.parse(raw) as { event: { channel: string } }).event.channel;
    const r = await post(raw);
    expect([r.status, await r.text()]).toEqual([200, ""]);
    expect(await linked("A")).toEqual([
      { external_id: `${TEAM.A}:U0LINKA1`, destination: channel, state: "pending" },
    ]);
    expect(await linked("B")).toEqual([]);
    // The code is used: a second send links nothing more.
    expect((await post(message(TEAM.A, "U0LINKA1", c))).status).toBe(200);
    expect(await linked("A")).toHaveLength(1);
  });

  it("a code links only from its org's own workspace; a workspace no org installed links nothing", async () => {
    const c = await code("B");
    const before = await written();
    for (const team of [TEAM.A, "T0NOBODY"])
      expect((await post(message(team, "U0LINKB1", c))).status).toBe(200);
    const after = await written();
    expect([after?.identities, after?.used]).toEqual([before?.identities, before?.used]);
    expect(after?.wrong).toBe((before?.wrong ?? 0) + 4); // two wrong tries, counted per account and globally
    // From B's own workspace it links in B.
    expect((await post(message(TEAM.B, "U0LINKB1", c))).status).toBe(200);
    expect((await linked("B")).map((i) => [i.external_id, i.state])).toEqual([
      [`${TEAM.B}:U0LINKB1`, "pending"],
    ]);
  });

  it("only a person's own message in a direct message is read; anything else writes nothing", async () => {
    const c = await code("A");
    const before = await written();
    for (const raw of [
      message(TEAM.A, "U0ANNA02", c, { channel_type: "channel", channel: "C0CHANNEL1" }),
      message(TEAM.A, "U0ANNA02", c, { channel_type: "group", channel: "G0GROUP001" }),
      message(TEAM.A, "U0ANNA02", c, { channel: "C0CHANNEL1" }),
      // A conversation that is not the app's direct message, whatever its id looks like.
      message(TEAM.A, "U0ANNA02", c, { channel_type: "mpim" }),
      message(TEAM.A, "U0ANNA02", c, { channel_type: undefined }),
      message(TEAM.A, "U0ANNA02", c, { bot_id: "B0BOT" }),
      message(TEAM.A, "U0ANNA02", c, { subtype: "message_changed" }),
      // A person of another workspace in a shared conversation.
      message(TEAM.A, "U0ANNA02", c, { team: TEAM.B }),
      message(TEAM.A, "U0ANNA02", c, { user_team: TEAM.B }),
      message(TEAM.A, "bad", c),
      message("nope", "U0ANNA02", c),
      message(TEAM.A, "U0ANNA02", "hello"),
      message(TEAM.A, "U0ANNA02", `${c} please`),
      JSON.stringify({
        type: "event_callback",
        team_id: TEAM.A,
        event: { type: "app_home_opened" },
      }),
      "not json",
      "[]",
    ]) {
      const r = await post(raw);
      expect([r.status, await r.text()]).toEqual([200, ""]);
    }
    // Slack's retry of an event is not read again: the first is done or under way.
    expect((await post(message(TEAM.A, "U0ANNA02", c), { retry: true })).status).toBe(200);
    expect(await written()).toEqual(before);
    // The same code still links from a direct message.
    expect((await post(message(TEAM.A, "U0ANNA02", c))).status).toBe(200);
    expect((await written())?.used).toBe((before?.used ?? 0) + 1);
  });

  it("A's person approves A's prompt once; a second press or a replayed request answers the first outcome", async () => {
    const o = await offered("A");
    const first = pressBody(TEAM.A, person.A, o.prompt, "approve");
    expect(await press(first)).toBe("approved");
    expect(posted.at(-1)?.url).toBe(
      (JSON.parse(new URLSearchParams(first).get("payload") ?? "") as { response_url: string })
        .response_url,
    );
    expect(await decisions(o.action)).toEqual([{ decision: "approve", user: ten.A.user }]);
    const [ev] = await admin<{ channel: string }>(
      sql`select data->>'channel' as channel from action_events where action_id = ${o.action}::uuid and data ? 'channel'`,
    );
    expect(ev?.channel).toBe("slack");
    expect(await press(pressBody(TEAM.A, person.A, o.prompt, "reject"))).toBe("already_decided");
    expect(await press(first)).toBe("already_decided");
    expect(await decisions(o.action)).toHaveLength(1);
    // B's own prompt, B's own person: rejected, in B.
    const b = await offered("B");
    expect(await press(pressBody(TEAM.B, person.B, b.prompt, "reject"))).toBe("rejected");
    expect(await decisions(b.action)).toEqual([{ decision: "reject", user: ten.B.user }]);
  });

  it("B's workspace, or A's person under another team id, cannot press A's prompt", async () => {
    const o = await offered("A");
    const before = await written();
    for (const [team, user] of [
      [TEAM.B, person.B],
      [TEAM.B, person.A],
      ["T0NOBODY", person.A],
      [TEAM.A, "U0STRANGER"],
    ] as const)
      expect(await press(pressBody(team, user, o.prompt, "approve"))).toBe("not_allowed");
    const after = await written();
    expect(after?.approvals).toBe(before?.approvals);
    expect(after?.prompts).toBe(before?.prompts);
    expect(after?.refused).toBe((before?.refused ?? 0) + 4);
    expect(await decisions(o.action)).toEqual([]);
    // Not a person of the payload's own workspace, or a Slack retry: not answered, nothing decided.
    expect(await press(pressBody(TEAM.A, person.A, o.prompt, "approve", { home: TEAM.B }))).toBeUndefined(); // prettier-ignore
    expect(await press(pressBody(TEAM.A, person.A, o.prompt, "approve"), { retry: true })).toBeUndefined(); // prettier-ignore
    expect(await decisions(o.action)).toEqual([]);
    expect(await press(pressBody(TEAM.A, person.A, o.prompt, "approve"))).toBe("approved");
  });

  it("chat off for the org refuses and keeps the prompt open", async () => {
    const o = await offered("A");
    const set = (on: boolean) =>
      withOrg(pgx.app, ten.A.org, (tx) =>
        writeNotificationSettings(tx, {
          userId: ten.A.user,
          chatEnabled: on,
          chatCeiling: null,
          destinations: [],
        }),
      );
    await set(false);
    try {
      expect(await press(pressBody(TEAM.A, person.A, o.prompt, "approve"))).toBe("chat_off");
    } finally {
      await set(true);
    }
    expect(await press(pressBody(TEAM.A, person.A, o.prompt, "approve"))).toBe("approved");
  });
});
