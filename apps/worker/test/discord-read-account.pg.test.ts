// REAL POSTGRES: a Discord read is marked with the account it was made with (ADR-037 §2). The
// set-up is the one of discord-read.pg.test.ts: two tenants, each with its own guild account.
import type { ConnectorRead, DiscordReadRequest } from "@levyrail/connectors-verified";
import type { BoundedRead } from "@levyrail/bounded-http";
import { connectorAccounts, reportExecutionResult, withOrg } from "@levyrail/db";
import { and, eq, isNull } from "drizzle-orm";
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
import { readAccountOf } from "../src/verify/read-account.js";
import { discordReader } from "../src/verify/discord-read.js";

const GUILD_A = "111111111111111111";
const GUILD_B = "222222222222222222";
const CHANNEL_A = "333333333333333333";
const CHANNEL_B = "444444444444444444";
const GUILD_A2 = "777777777777777777";
const CHANNEL_A2 = "888888888888888888";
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
  const guildOf = (url: string) =>
    url.includes(CHANNEL_A2) ? GUILD_A2 : url.includes(CHANNEL_A) ? GUILD_A : GUILD_B;
  const channelOf = (url: string) =>
    url.includes(CHANNEL_A2) ? CHANNEL_A2 : url.includes(CHANNEL_A) ? CHANNEL_A : CHANNEL_B;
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
            channel_id: channelOf(url),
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
    // A second live guild of A: each read must name the account of its own guild.
    await bind(a, GUILD_A2);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const liveAccount = async (t: DelegatedTenant, guild: string) =>
    (
      await pgx.admin
        .select({ id: connectorAccounts.id })
        .from(connectorAccounts)
        .where(
          and(
            eq(connectorAccounts.orgId, t.org),
            eq(connectorAccounts.provider, "discord"),
            eq(connectorAccounts.host, guild),
            isNull(connectorAccounts.revokedAt),
          ),
        )
    ).map((r) => r.id);

  it("each read is marked with the account of its own guild, of A's two and B's one; a refused read has no mark", async () => {
    const seen = new Set<string | null>();
    for (const [t, guild, channel] of [
      [a, GUILD_A, CHANNEL_A],
      [a, GUILD_A2, CHANNEL_A2],
      [b, GUILD_B, CHANNEL_B],
    ] as const) {
      const s = await startDelegated(pgx.app, t, t.keys[0]);
      await report(s, MESSAGE);
      const r = await port(t)(req(s, guild, channel));
      expect(r.result).toBe("ok");
      const [mine] = await liveAccount(t, guild);
      expect(mine).toMatch(/^[0-9a-f-]{36}$/);
      expect(readAccountOf(r)).toBe(mine);
      seen.add(readAccountOf(r));
    }
    expect(seen.size).toBe(3);
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    await report(s, MESSAGE);
    const refused = await port(a)(req(s, GUILD_B, CHANNEL_B));
    expect(refused.result).toBe("unavailable");
    expect(readAccountOf(refused)).toBeNull();
  });
});
