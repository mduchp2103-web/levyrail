import { describe, expect, it } from "vitest";
import {
  AnomalyAlertList,
  BudgetStatus,
  ChatIdentity,
  ChatIdentityList,
  ChatLink,
  EmailCheckAccepted,
  NotificationSettings,
  WalletLimit,
  WalletLimitList,
} from "../../../packages/contracts/src/api/index.js";
import { FAKE_ORGS, createFakeClient } from "../src/dev/fake-client.js";

/** The dev fake refuses what the real API refuses, with a 400 and never a thrown TypeError. */
const [A, B] = FAKE_ORGS;
const refused = {
  problem: {
    status: 400,
    code: "validation_failed",
    // §1.7: `errors[]` says where.
    errors: expect.arrayContaining([
      { path: expect.stringMatching(/^\$/) as unknown, message: expect.any(String) as unknown },
    ]) as unknown,
  },
};
const notFound = { problem: { status: 404, code: "not_found" } };
const SETTINGS = "/v1/notifications/settings";
const WALLETS = "/v1/wallets/limits";
const dest = (channel: string, destination: unknown, more: object = {}) => ({
  channel,
  destination,
  events: ["anomaly_alert"],
  enabled: true,
  ...more,
});
const settings = (more: object = {}) => ({
  chat_enabled: false,
  chat_ceiling: null,
  destinations: [dest("email", "ops@example.test")],
  ...more,
});
/** A wallet limit's request fields only: the answer's totals and updated_at are refused. */
const requestOf = (w: WalletLimit) => ({
  network: w.network,
  asset: w.asset,
  wallet: w.wallet,
  max_per_payment: w.max_per_payment,
  max_per_day: w.max_per_day,
  max_per_month: w.max_per_month,
  allowed_recipients: w.allowed_recipients,
  if_version: w.version,
});
const wallet = (more: object = {}) => ({
  network: "eip155:84532",
  wallet: "0x1111111111111111111111111111111111111111",
  asset: "0x00000000000000000000000000000000000a55e2",
  max_per_payment: null,
  max_per_day: null,
  max_per_month: null,
  allowed_recipients: null,
  if_version: null,
  ...more,
});

describe.each([A, B])("dev fake input checks (%s)", (org) => {
  it("a chat ceiling above int64 or a destination without a boolean enabled is refused", async () => {
    const client = createFakeClient(org);
    const now = await client.request<{
      chat_enabled: boolean;
      chat_ceiling: unknown;
      destinations: Record<string, unknown>[];
    }>("GET", SETTINGS);
    const body = {
      chat_enabled: now.chat_enabled,
      chat_ceiling: now.chat_ceiling,
      destinations: now.destinations.map((d) => ({
        channel: d["channel"],
        destination: d["destination"],
        events: d["events"],
        enabled: d["enabled"],
      })),
    };
    await expect(client.request("PUT", SETTINGS, body)).resolves.toBeDefined();
    await expect(
      client.request("PUT", SETTINGS, {
        ...body,
        chat_ceiling: { amount_micros: "9999999999999999999", currency: "USD" },
      }),
    ).rejects.toMatchObject(refused);
    await expect(
      client.request("PUT", SETTINGS, {
        ...body,
        destinations: [dest("email", "a@b.example", { enabled: "yes" })],
      }),
    ).rejects.toMatchObject(refused);
  });

  it("a ceiling amount that is a number is refused, never echoed back (hard rule 1)", async () => {
    const client = createFakeClient(org);
    await expect(
      client.request(
        "PUT",
        SETTINGS,
        settings({ chat_ceiling: { amount_micros: 5, currency: "USD" } }),
      ),
    ).rejects.toMatchObject(refused);
    await expect(
      client.request(
        "PUT",
        SETTINGS,
        settings({ chat_ceiling: { amount_micros: "5", currency: 5 } }),
      ),
    ).rejects.toMatchObject(refused);
  });

  it.each([
    ["a null body", null],
    ["no chat_ceiling key", { chat_enabled: false, destinations: [] }],
    ["a null destination", settings({ destinations: [null] })],
    ["a destination that is not a string", settings({ destinations: [dest("email", 7)] })],
    [
      "events as a string",
      settings({ destinations: [dest("email", "a@b.example", { events: "anomaly_alert" })] }),
    ],
    ["an unknown field", settings({ muted: true })],
    [
      "an unknown ceiling field",
      settings({ chat_ceiling: { amount_micros: "1", currency: "USD", x: 1 } }),
    ],
    [
      "an unknown destination field",
      settings({ destinations: [dest("email", "a@b.example", { id: "x" })] }),
    ],
    [
      "an event listed twice",
      settings({
        destinations: [
          dest("email", "a@b.example", { events: ["kill_switch_on", "kill_switch_on"] }),
        ],
      }),
    ],
    [
      "21 destinations",
      settings({ destinations: Array.from({ length: 21 }, () => dest("email", "a@b.example")) }),
    ],
    [
      "a Slack webhook URL",
      settings({ destinations: [dest("slack", "https://hooks.slack.com/services/T0/B0/x")] }),
    ],
    ["a lower-case Slack id", settings({ destinations: [dest("slack", "c0fake0000b")] })],
    ["a Telegram handle", settings({ destinations: [dest("telegram", "@someone")] })],
    ["a Telegram id of zero", settings({ destinations: [dest("telegram", "0")] })],
    ["an address without a domain", settings({ destinations: [dest("email", "a@b")] })],
  ])("notification settings with %s are a 400 with errors[]", async (_, body) => {
    await expect(createFakeClient(org).request("PUT", SETTINGS, body)).rejects.toMatchObject(
      refused,
    );
  });

  it("each channel's own form is accepted, 20 destinations at most", async () => {
    const client = createFakeClient(org);
    const ok = [
      dest("slack", "C0FAKE0000B"),
      dest("telegram", "-1001234"),
      dest("email", "a.b@c.example"),
    ];
    const saved = await client.request("PUT", SETTINGS, settings({ destinations: ok }));
    expect(NotificationSettings.parse(saved).destinations.map((d) => d.destination)).toEqual(
      ok.map((d) => d.destination),
    );
    const twenty = Array.from({ length: 20 }, () => dest("email", "a@b.example"));
    await expect(
      client.request("PUT", SETTINGS, settings({ destinations: twenty })),
    ).resolves.toBeDefined();
  });

  it.each([
    ["a null body", null],
    ["a non-string asset", wallet({ asset: 7 })],
    ["a null wallet", wallet({ wallet: null })],
    ["an unknown field", wallet({ note: "x" })],
    ["totals sent back", wallet({ totals: {} })],
    ["a missing limit", { ...wallet(), max_per_day: undefined }],
    [
      "a recipient listed twice",
      wallet({ allowed_recipients: [`0x${"a".repeat(40)}`, `0x${"A".repeat(40)}`] }),
    ],
    ["an asset of another network", wallet({ network: "eip155:8453" })],
  ])("a wallet limit with %s is a 400 with errors[], not a crash", async (_, body) => {
    await expect(createFakeClient(org).request("PUT", WALLETS, body)).rejects.toMatchObject(
      refused,
    );
  });

  it("a new wallet starts at zero, is listed in order and is stored lower-cased", async () => {
    const client = createFakeClient(org);
    const before = WalletLimitList.parse(await client.request("GET", WALLETS)).data;
    const saved = WalletLimit.parse(
      await client.request(
        "PUT",
        WALLETS,
        wallet({
          network: "eip155:8453",
          asset: "0x00000000000000000000000000000000000A55E1",
          wallet: `0x${"0".repeat(38)}AB`,
          allowed_recipients: [`0x${"C".repeat(40)}`],
        }),
      ),
    );
    expect(saved).toMatchObject({
      asset: "0x00000000000000000000000000000000000a55e1",
      wallet: `0x${"0".repeat(38)}ab`,
      allowed_recipients: [`0x${"c".repeat(40)}`],
      totals: { held_today: "0", spent_today: "0", held_this_month: "0", spent_this_month: "0" },
    });
    const after = WalletLimitList.parse(await client.request("GET", WALLETS)).data;
    const key = (w: { network: string; asset: string; wallet: string }) =>
      [w.network, w.asset, w.wallet].join(" ");
    expect(after).toHaveLength(before.length + 1);
    expect(after.map(key)).toEqual(after.map(key).sort());
  });

  it("an answer changed by its reader does not change the fake", async () => {
    const client = createFakeClient(org);
    const s = await client.request<{ destinations: { destination: string }[] }>("GET", SETTINGS);
    const w = await client.request<{ data: { totals: { held_today: string } }[] }>("GET", WALLETS);
    const b = await client.request<{ limit_micros: string }>("GET", "/v1/budget");
    const c = await client.request<{ identities: { state: string }[] }>(
      "GET",
      "/v1/chat/identities",
    );
    const copies = JSON.stringify([s, w, b, c]);
    for (const d of s.destinations) d.destination = "changed";
    for (const x of w.data) x.totals.held_today = "9";
    b.limit_micros = "1";
    for (const i of c.identities) i.state = "revoked";
    const again = await Promise.all([
      client.request("GET", SETTINGS),
      client.request("GET", WALLETS),
      client.request("GET", "/v1/budget"),
      client.request("GET", "/v1/chat/identities"),
    ]);
    expect(JSON.stringify(again)).toBe(copies);
  });

  it("every answer parses with the contract's schema", async () => {
    const client = createFakeClient(org);
    const get = (path: string) => client.request("GET", path);
    const check = (schema: { safeParse(v: unknown): { error?: unknown } }, value: unknown) => {
      expect(schema.safeParse(value).error).toBeUndefined();
    };
    check(BudgetStatus, await get("/v1/budget"));
    const s = NotificationSettings.parse(await get(SETTINGS));
    check(
      NotificationSettings,
      await client.request("PUT", SETTINGS, {
        ...s,
        destinations: s.destinations.map(({ channel, destination, events, enabled }) => ({
          channel,
          destination,
          events,
          enabled,
        })),
      }),
    );
    check(ChatLink, await client.request("POST", "/v1/chat/links", { provider: "telegram" }));
    check(
      EmailCheckAccepted,
      await client.request("POST", "/v1/notifications/email-checks", { email: "a@b.example" }),
    );
    const ids = ChatIdentityList.parse(await get("/v1/chat/identities"));
    for (const i of ids.identities) {
      if (i.state === "pending")
        check(ChatIdentity, await client.request("POST", `/v1/chat/identities/${i.id}/confirm`));
      check(ChatIdentity, await client.request("DELETE", `/v1/chat/identities/${i.id}`));
    }
    const w = WalletLimitList.parse(await get(WALLETS));
    for (const x of w.data) check(WalletLimit, await client.request("PUT", WALLETS, requestOf(x)));
    check(AnomalyAlertList, await get("/v1/anomaly/alerts"));
  });

  it("a chat link is 10 Crockford characters, valid 10 minutes, for a provider of the list", async () => {
    const client = createFakeClient(org);
    const t0 = Date.now();
    const link = ChatLink.parse(
      await client.request("POST", "/v1/chat/links", { provider: "slack" }),
    );
    const left = Date.parse(link.expires_at) - t0;
    expect(left).toBeGreaterThanOrEqual(600_000);
    expect(left).toBeLessThan(605_000);
    for (const body of [null, {}, { provider: "discord" }, { provider: "telegram", user: "x" }])
      await expect(client.request("POST", "/v1/chat/links", body)).rejects.toMatchObject(refused);
  });

  it("an e-mail check takes the contract's addresses and is valid 24 hours", async () => {
    const client = createFakeClient(org);
    const t0 = Date.now();
    const { expires_at } = EmailCheckAccepted.parse(
      await client.request("POST", "/v1/notifications/email-checks", { email: "a.b@c.example" }),
    );
    const left = Date.parse(expires_at) - t0;
    expect(left).toBeGreaterThanOrEqual(86_400_000);
    expect(left).toBeLessThan(86_405_000);
    for (const body of [
      null,
      { email: "a@b" },
      { email: "a@b.example", x: 1 },
      { email: `${"a".repeat(250)}@b.example` },
    ])
      await expect(
        client.request("POST", "/v1/notifications/email-checks", body),
      ).rejects.toMatchObject(refused);
  });

  it("a malformed or repeated budget currency is a 400", async () => {
    const client = createFakeClient(org);
    for (const q of ["usd", "US", "USD&currency=EUR"])
      await expect(client.request("GET", `/v1/budget?currency=${q}`)).rejects.toMatchObject(
        refused,
      );
  });
});

describe("dev fake chat confirmation (§4.15)", () => {
  it("only a pending identity of one's own org is confirmed; anything else is the generic 404", async () => {
    const a = createFakeClient(A);
    const b = createFakeClient(B);
    type List = { identities: { id: string; state: string }[] };
    const [live] = (await a.request<List>("GET", "/v1/chat/identities")).identities;
    const [pending] = (await b.request<List>("GET", "/v1/chat/identities")).identities;
    if (live?.state !== "live" || pending?.state !== "pending") throw new Error("sample changed");
    await expect(
      a.request("POST", `/v1/chat/identities/${pending.id}/confirm`),
    ).rejects.toMatchObject(notFound);
    await expect(a.request("POST", `/v1/chat/identities/${live.id}/confirm`)).rejects.toMatchObject(
      notFound,
    );
    await expect(
      b.request("POST", `/v1/chat/identities/${pending.id}/confirm`),
    ).resolves.toMatchObject({
      state: "live",
    });
    await expect(
      b.request("POST", `/v1/chat/identities/${pending.id}/confirm`),
    ).rejects.toMatchObject(notFound);
    await a.request("DELETE", `/v1/chat/identities/${live.id}`);
    await expect(a.request("POST", `/v1/chat/identities/${live.id}/confirm`)).rejects.toMatchObject(
      notFound,
    );
  });
});
