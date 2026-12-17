// REAL POSTGRES: the Discord case of the worker's `connector_read` port (ADR-029 §2.2). Two
// tenants, each with its own guild account and its own action. The guild comes only from the org's
// live account row; the Discord side is a recording stub, so the test proves what would be sent.
import type { ConnectorRead, DiscordReadRequest } from "@levyrail/connectors-verified";
import type { BoundedRead } from "@levyrail/bounded-http";
import { connectorAccounts, reportExecutionResult, withOrg } from "@levyrail/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  type StartedAction,
  delegatedTenant,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { connectorReadPort } from "../src/verify/connector-read.js";
import { discordReader } from "../src/verify/discord-read.js";

const GUILD_A = "111111111111111111";
const GUILD_B = "222222222222222222";
const CHANNEL_A = "333333333333333333";
const CHANNEL_B = "444444444444444444";
const BOT = "555555555555555555";
const MESSAGE = "666666666666666666";
const HASH = "a".repeat(64);

const reply = (status: number, json?: unknown): BoundedRead => {
  const base = { url: null, redirects: [], addressClass: "public" as const, classified: true };
  return status >= 200 && status < 300
    ? { ...base, kind: "response", finalUrl: "x", status, body: Buffer.from(JSON.stringify(json)) }
    : { ...base, kind: "error", error: "http_error", finalUrl: "x", status };
};

describePg("connector_read port, Discord (real Postgres)", () => {
  let pgx: FreshPostgres;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  const urls: string[] = [];
  const guildOf = (url: string) => (url.includes(CHANNEL_A) ? GUILD_A : GUILD_B);
  const reader = discordReader({
    botToken: "bot-token-for-tests-only-0000",
    botUserId: BOT,
    read: { devPrivateHosts: new Set() },
    get: (url) => {
      urls.push(url);
      if (url.includes("/permissions/member/"))
        return Promise.resolve(reply(200, { permissions: "1024" }));
      if (url.includes("/messages/"))
        return Promise.resolve(
          reply(200, {
            id: MESSAGE,
            channel_id: url.includes(CHANNEL_A) ? CHANNEL_A : CHANNEL_B,
            content: "hello",
            edited_timestamp: null,
          }),
        );
      return Promise.resolve(reply(200, { id: "c", guild_id: guildOf(url), type: 0 }));
    },
  });
  const port = (t: DelegatedTenant, discord: typeof reader | null = reader) =>
    connectorReadPort(
      { db: pgx.worker, key: null, read: { devPrivateHosts: new Set() }, discord },
      t.org,
    ) as (r: DiscordReadRequest) => Promise<ConnectorRead<unknown>>;
  const req = (s: StartedAction, guild: string, channel: string): DiscordReadRequest => ({
    provider: "discord",
    operation: "channel_message",
    params: { provider: "discord", guild_id: guild, channel_id: channel, text_sha256: HASH },
    action_id: s.action,
  });
  const bind = (t: DelegatedTenant, guild: string) => {
    const id = crypto.randomUUID();
    return pgx.admin.insert(connectorAccounts).values({
      id,
      orgId: t.org,
      provider: "discord",
      label: "Guild",
      host: guild,
      credentialRef: `connector/${id}`,
      createdByUserId: t.user,
    });
  };
  const report = (s: StartedAction, id: string) =>
    withOrg(pgx.app, s.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: s.action,
        tokenId: s.tokenId,
        tokenHash: s.tokenHash,
        apiKeyId: s.key,
        outcome: "succeeded",
        externalActionId: id,
        cost: { state: "unknown" },
        idempotencyKey: `report:${s.action}`,
        fingerprint: hex(`body:${s.action}`),
      }),
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    a = await delegatedTenant(pgx, "DcA", 1_000_000n);
    b = await delegatedTenant(pgx, "DcB", 1_000_000n);
    await bind(a, GUILD_A);
    await bind(b, GUILD_B);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("reads the reported message of the org's own guild, with the token time and the reported id from Levyrail's records", async () => {
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    await report(s, MESSAGE);
    urls.length = 0;
    const r = await port(a)(req(s, GUILD_A, CHANNEL_A));
    expect(r.result).toBe("ok");
    if (r.result !== "ok") return;
    expect(r.context.reported_object_id).toBe(MESSAGE);
    expect(Number.isFinite(Date.parse(r.context.token_issued_at))).toBe(true);
    expect(r.objects).toHaveLength(1);
    expect(urls).toHaveLength(3);
  });

  it("tenant isolation: A cannot read B's guild or channel, and nothing is sent to Discord", async () => {
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    await report(s, MESSAGE);
    urls.length = 0;
    // B's guild named by A's plan: A has no account for it
    expect(await port(a)(req(s, GUILD_B, CHANNEL_B))).toEqual({
      result: "unavailable",
      code: "no_credential",
    });
    expect(urls).toHaveLength(0);
    // A's own guild with B's channel: the channel read says it is another guild's
    expect(await port(a)(req(s, GUILD_A, CHANNEL_B))).toEqual({
      result: "unavailable",
      code: "account_mismatch",
    });
    expect(urls).toHaveLength(1);
  });

  it("a revoked account is not read", async () => {
    const t = await delegatedTenant(pgx, "DcC", 1_000_000n);
    const guild = "777777777777777777";
    await bind(t, guild);
    await pgx.admin
      .update(connectorAccounts)
      .set({ revokedAt: new Date(), revokedByUserId: t.user })
      .where(and(eq(connectorAccounts.orgId, t.org), eq(connectorAccounts.host, guild)));
    const s = await startDelegated(pgx.app, t, t.keys[0]);
    urls.length = 0;
    expect(await port(t)(req(s, guild, CHANNEL_A))).toEqual({
      result: "unavailable",
      code: "no_credential",
    });
    expect(urls).toHaveLength(0);
  });

  it("no verifier bot configured ends no_credential; an action with no token is not read", async () => {
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    urls.length = 0;
    expect(await port(a, null)(req(s, GUILD_A, CHANNEL_A))).toEqual({
      result: "unavailable",
      code: "no_credential",
    });
    const none = await startDelegated(pgx.app, a, a.keys[0], { token: false });
    expect(await port(a)(req(none, GUILD_A, CHANNEL_A))).toEqual({
      result: "unavailable",
      code: "read_failed",
    });
    expect(urls).toHaveLength(0);
  });

  it("an action of another org is not read with this org's guild", async () => {
    const sb = await startDelegated(pgx.app, b, b.keys[0]);
    urls.length = 0;
    // A's port, B's action id: the token row is not A's
    expect(await port(a)(req(sb, GUILD_A, CHANNEL_A))).toEqual({
      result: "unavailable",
      code: "read_failed",
    });
    expect(urls).toHaveLength(0);
  });
});
