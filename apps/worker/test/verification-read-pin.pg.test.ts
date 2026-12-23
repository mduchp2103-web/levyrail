// REAL POSTGRES: a verify-only read (ADR-032 §3.4) through the three providers that do not take the
// generic path: WooCommerce (a local HTTPS store), Discord and Teams (recording fake readers). A
// verification's account is the only one its read may use: none pinned is no_credential, another
// account of the same org is account_mismatch, both before anything is sent. Two tenants, A and B.
import { randomBytes, randomUUID } from "node:crypto";
import type {
  ConnectorRead,
  ConnectorReadRequest,
  DiscordReadRequest,
  TeamsReadRequest,
} from "@levyrail/connectors-verified";
import { connectConnectorBinding, sealConnectorSecret } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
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
import { type ConnectorReadDeps, connectorReadPort } from "../src/verify/connector-read.js";
import type { discordReader } from "../src/verify/discord-read.js";
import type { teamsReader } from "../src/verify/teams-read.js";
import { PROVIDER_HOSTS, providerLookup, startConnectorSite } from "./connector-site.js";

const SINCE = "2027-01-15T07:00:00.000Z";
const SHOP = "shop.example.com";
const STORE = "store.example.org";
const API = "/wp-json/wc/v3";
const REFUND_FIELDS = "dp=6&_fields=id,amount,refunded_payment,date_created_gmt";
const fakeKey = (c: string, d: string) => `ck_${c.repeat(40)}:cs_${d.repeat(40)}`;
const KEY = { aShop: fakeKey("a", "b"), aStore: fakeKey("c", "d"), bShop: fakeKey("e", "f") };
const basic = (k: string) => `Basic ${Buffer.from(k, "utf8").toString("base64")}`;
const GUILD_A = "111111111111111111";
const GUILD_A2 = "121212121212121212";
const GUILD_B = "222222222222222222";
const CHANNEL = "333333333333333333";
const SNOWFLAKE = "666666666666666666";
const TENANT_X = "11111111-1111-4111-8111-111111111111";
const TENANT_Y = "22222222-2222-4222-8222-222222222222";
const TEAM_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TEAM_A2 = "a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2";
const TEAM_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TEAMS_MESSAGE = "1614618259349";
const HASH = "a".repeat(64);
const SENDER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

type Provider = "woocommerce" | "discord" | "teams";
type Who = "a" | "b";
/** What a fake reader was asked: the context the port built from Levyrail's records. */
type Seen = { tokenIssuedAt: string; reported: string | null; account: unknown };

describePg("verify-only reads are pinned to their account: WooCommerce, Discord, Teams", () => {
  let pgx: FreshPostgres;
  let site: Awaited<ReturnType<typeof startConnectorSite>>;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  const key = { id: "k1", key: randomBytes(32) };
  /** The accounts each tenant holds, by provider: the first is the live one a request names. */
  const acc = {
    woocommerce: { a: [] as string[], b: [] as string[] },
    discord: { a: [] as string[], b: [] as string[] },
    teams: { a: [] as string[], b: [] as string[] },
  };
  const calls: Seen[] = [];
  const fake = (): { read: (req: unknown, ctx: Seen) => Promise<ConnectorRead<unknown>> } => ({
    read: (_req, ctx) => {
      calls.push({
        tokenIssuedAt: ctx.tokenIssuedAt,
        reported: ctx.reported,
        account: ctx.account,
      });
      return Promise.resolve({
        result: "ok",
        context: { token_issued_at: ctx.tokenIssuedAt, reported_object_id: ctx.reported },
        objects: [],
        truncated: false,
      });
    },
  });
  const deps = (): ConnectorReadDeps => ({
    db: pgx.app,
    key,
    devPort: site.port,
    read: {
      devPrivateHosts: new Set<string>(PROVIDER_HOSTS),
      ca: site.ca,
      lookup: providerLookup,
      env: { LEVYRAIL_ENV: "development" },
      timeoutMs: 1500,
    },
    discord: fake() as unknown as ReturnType<typeof discordReader>,
    teams: fake() as unknown as ReturnType<typeof teamsReader>,
  });
  const call = (t: DelegatedTenant, req: unknown): Promise<ConnectorRead<unknown>> =>
    (connectorReadPort(deps(), t.org) as (r: ConnectorReadRequest) => Promise<ConnectorRead<unknown>>)(req as ConnectorReadRequest); // prettier-ignore
  const who = (t: DelegatedTenant): Who => (t === a ? "a" : "b");

  /** A live WooCommerce account and its sealed key, as the connect route stores them. */
  const connectWoo = async (t: DelegatedTenant, host: string, secret: string) => {
    const id = randomUUID();
    const sealed = sealConnectorSecret(
      key,
      { orgId: t.org, accountId: id, provider: "woocommerce", host },
      secret,
    );
    await queryRows(
      pgx.admin,
      sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id)
          values (${id}::uuid, ${t.org}::uuid, 'woocommerce', 'Store', ${host}, ${`connector/${id}`}, ${t.user}::uuid)`,
    );
    await queryRows(
      pgx.admin,
      sql`insert into connector_secrets (account_id, org_id, key_id, nonce, ciphertext, created_at)
          select a.id, a.org_id, ${sealed.keyId}, ${Buffer.from(sealed.nonce)}, ${Buffer.from(sealed.ciphertext)}, a.created_at
            from connector_accounts a where a.id = ${id}::uuid`,
    );
    return id;
  };
  /** A Discord guild or a Teams tenant with its teams, bound by `connect_connector_binding()`. */
  const bind = async (
    t: DelegatedTenant,
    provider: "discord" | "teams",
    host: string,
    teams: string[] | null,
  ) => {
    const r = await connectConnectorBinding(pgx.app, t.org, {
      id: randomUUID(),
      userId: t.user,
      provider,
      label: "Bound",
      host,
      objectIds: teams,
    });
    if (r === null) throw new Error("binding refused");
    return r.id;
  };
  const OBJECT: Record<Provider, string> = {
    woocommerce: "77",
    discord: SNOWFLAKE,
    teams: TEAMS_MESSAGE,
  };
  const TYPE: Record<Provider, string> = {
    woocommerce: "woocommerce.refund_order",
    discord: "discord.post_message",
    teams: "teams.post_message",
  };
  /** A person's verification of `t`, still reading; by default pinned to t's first account. */
  const verification = async (
    t: DelegatedTenant,
    provider: Provider,
    accountId: string | null = acc[provider][who(t)][0] ?? null,
  ) => {
    const id = randomUUID();
    // Set-up only: the row the API's function would write, past its guard trigger.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`
      insert into verifications (id, org_id, created_by_user_id, type, provider, account_id,
        object_id, since, tier, wait, idempotency_key, request_sha256, expected_sha256, state,
        created_at)
      values (${id}::uuid, ${t.org}::uuid, ${t.user}::uuid, ${TYPE[provider]}, ${provider},
        ${accountId}::uuid, ${OBJECT[provider]}, ${SINCE}::timestamptz, 'lite', 'async',
        ${`k-${id}`}, ${"a".repeat(64)}, ${"b".repeat(64)}, 'reading', now())`);
    });
    return id;
  };
  const wooReq = (v: string): ConnectorReadRequest => ({
    provider: "woocommerce",
    operation: "refunds_for_order",
    params: {
      provider: "woocommerce",
      store: SHOP,
      order: { id: "1001" },
      amount_micros: "10490000",
      currency: "EUR",
    },
    verification_id: v,
  });
  const discordReq = (v: string, guild = GUILD_A): DiscordReadRequest => ({
    provider: "discord",
    operation: "channel_message",
    params: { provider: "discord", guild_id: guild, channel_id: CHANNEL, text_sha256: HASH },
    verification_id: v,
  });
  const teamsReq = (v: string, team = TEAM_A): TeamsReadRequest => ({
    provider: "teams",
    operation: "channel_message",
    params: {
      provider: "teams",
      team_id: team,
      channel_id: "19:abc_DEF-1@thread.tacv2",
      body_type: "text",
      text_sha256: HASH,
      sender_id: SENDER,
    },
    verification_id: v,
  });
  const nothingSent = () => {
    expect(site.seen).toEqual([]);
    expect(calls).toEqual([]);
  };
  const unavailable = (code: string) => ({ result: "unavailable", code });

  beforeAll(async () => {
    pgx = await freshPostgres();
    site = await startConnectorSite();
    a = await delegatedTenant(pgx, "VpA", 1_000_000n);
    b = await delegatedTenant(pgx, "VpB", 1_000_000n);
    // A: two stores, two guilds, two Microsoft tenants; B: one of each (B's store is A's SHOP).
    acc.woocommerce.a.push(await connectWoo(a, SHOP, KEY.aShop), await connectWoo(a, STORE, KEY.aStore)); // prettier-ignore
    acc.woocommerce.b.push(await connectWoo(b, SHOP, KEY.bShop));
    acc.discord.a.push(await bind(a, "discord", GUILD_A, null), await bind(a, "discord", GUILD_A2, null)); // prettier-ignore
    acc.discord.b.push(await bind(b, "discord", GUILD_B, null));
    acc.teams.a.push(await bind(a, "teams", TENANT_X, [TEAM_A]), await bind(a, "teams", TENANT_Y, [TEAM_A2])); // prettier-ignore
    acc.teams.b.push(await bind(b, "teams", TENANT_X, [TEAM_B]));
  });
  afterAll(async () => {
    await site.close();
    await pgx.close();
  });
  beforeEach(() => {
    site.seen.length = 0;
    site.routes.clear();
    calls.length = 0;
  });

  it("WooCommerce: A's verification on A's live store reads with A's key, since and object_id as context", async () => {
    site.routes.set(`${SHOP} ${API}/orders/1001?_fields=id,currency`, {
      status: 200,
      json: { id: 1001, currency: "EUR" },
    });
    site.routes.set(`${SHOP} ${API}/orders/1001/refunds/77?${REFUND_FIELDS}`, {
      status: 200,
      json: { id: 77, amount: "10.490000", refunded_payment: true, date_created_gmt: "2027-01-15T07:00:10" }, // prettier-ignore
    });
    const r = await call(a, wooReq(await verification(a, "woocommerce")));
    expect(r).toMatchObject({
      result: "ok",
      context: { token_issued_at: SINCE, reported_object_id: "77" },
      objects: [{ id: "77" }],
    });
    expect(site.seen.map((x) => [x.host, x.headers.authorization])).toEqual([
      [SHOP, basic(KEY.aShop)],
      [SHOP, basic(KEY.aShop)],
    ]);
  });

  it("WooCommerce: no account pinned is no_credential; A's other store is account_mismatch; B naming A's verification is read_failed; nothing is sent", async () => {
    const none = await verification(a, "woocommerce", null);
    expect(await call(a, wooReq(none))).toEqual(unavailable("no_credential"));
    const other = await verification(a, "woocommerce", acc.woocommerce.a[1]);
    expect(await call(a, wooReq(other))).toEqual(unavailable("account_mismatch"));
    const ofA = await verification(a, "woocommerce");
    expect(await call(b, wooReq(ofA))).toEqual(unavailable("read_failed"));
    nothingSent();
  });

  it("Discord: A's verification on A's live guild calls the reader once, with since and object_id", async () => {
    const r = await call(a, discordReq(await verification(a, "discord")));
    expect(r).toMatchObject({ result: "ok" });
    expect(calls).toEqual([
      { tokenIssuedAt: SINCE, reported: SNOWFLAKE, account: { guildId: GUILD_A } },
    ]);
    expect(site.seen).toEqual([]);
  });

  it("Discord: no account pinned is no_credential; A's other guild is account_mismatch; B naming A's verification is read_failed; the reader is never called", async () => {
    const none = await verification(a, "discord", null);
    expect(await call(a, discordReq(none))).toEqual(unavailable("no_credential"));
    const other = await verification(a, "discord", acc.discord.a[1]);
    expect(await call(a, discordReq(other))).toEqual(unavailable("account_mismatch"));
    const ofA = await verification(a, "discord");
    // A pin, but no live account of A for the guild read: no_credential, as on every provider.
    expect(await call(a, discordReq(ofA, GUILD_B))).toEqual(unavailable("no_credential"));
    expect(await call(b, discordReq(ofA, GUILD_B))).toEqual(unavailable("read_failed"));
    expect(await call(b, discordReq(ofA))).toEqual(unavailable("read_failed"));
    nothingSent();
  });

  it("Teams: A's verification on A's bound team calls the reader once, with since and object_id", async () => {
    const r = await call(a, teamsReq(await verification(a, "teams")));
    expect(r).toMatchObject({ result: "ok" });
    expect(calls).toEqual([
      {
        tokenIssuedAt: SINCE,
        reported: TEAMS_MESSAGE,
        account: { tenantId: TENANT_X, teamIds: [TEAM_A] },
      },
    ]);
    expect(site.seen).toEqual([]);
  });

  it("Teams: no account pinned is no_credential; A's other tenant is account_mismatch; B naming A's verification is read_failed; the reader is never called", async () => {
    const none = await verification(a, "teams", null);
    expect(await call(a, teamsReq(none))).toEqual(unavailable("no_credential"));
    const other = await verification(a, "teams", acc.teams.a[1]);
    expect(await call(a, teamsReq(other))).toEqual(unavailable("account_mismatch"));
    const ofA = await verification(a, "teams");
    expect(await call(b, teamsReq(ofA, TEAM_B))).toEqual(unavailable("read_failed"));
    expect(await call(b, teamsReq(ofA))).toEqual(unavailable("read_failed"));
    nothingSent();
  });

  it("B's own verifications read on B's accounts only, in each provider", async () => {
    site.routes.set(`${SHOP} ${API}/orders/1001?_fields=id,currency`, {
      status: 200,
      json: { id: 1001, currency: "EUR" },
    });
    site.routes.set(`${SHOP} ${API}/orders/1001/refunds/77?${REFUND_FIELDS}`, {
      status: 404,
      json: { code: "woocommerce_rest_shop_order_refund_invalid_id" },
    });
    expect(await call(b, wooReq(await verification(b, "woocommerce")))).toMatchObject({ result: "ok" }); // prettier-ignore
    expect(site.seen.map((x) => x.headers.authorization)).toEqual([
      basic(KEY.bShop),
      basic(KEY.bShop),
    ]);
    expect((await call(b, discordReq(await verification(b, "discord"), GUILD_B))).result).toBe("ok"); // prettier-ignore
    expect((await call(b, teamsReq(await verification(b, "teams"), TEAM_B))).result).toBe("ok");
    expect(calls.map((c) => c.account)).toEqual([
      { guildId: GUILD_B },
      { tenantId: TENANT_X, teamIds: [TEAM_B] },
    ]);
  });
  it("Teams: one team live under two tenants of A is read for no one, never one picked; B's team still reads", async () => {
    const TEAM_D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const z = await bind(a, "teams", "55555555-5555-4555-8555-555555555555", [TEAM_D]);
    await bind(a, "teams", "66666666-6666-4666-8666-666666666666", [TEAM_D]);
    expect(await call(a, teamsReq(await verification(a, "teams", z), TEAM_D))).toEqual(
      unavailable("no_credential"),
    );
    nothingSent();
    expect((await call(b, teamsReq(await verification(b, "teams"), TEAM_B))).result).toBe("ok");
  });
});
