// REAL POSTGRES: a Teams read is marked with the account its team is bound to (ADR-037 §2). The
// set-up is the one of teams-read.pg.test.ts: two orgs, each with its own binding of tenant X.
import type { ConnectorRead, TeamsReadRequest } from "@levyrail/connectors-verified";
import type { BoundedRead } from "@levyrail/bounded-http";
import {
  connectConnectorBinding,
  connectorAccounts,
  reportExecutionResult,
  withOrg,
} from "@levyrail/db";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  type StartedAction,
  delegatedTenant,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import { connectFlow } from "../../../packages/db/test/connector-flow-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { connectorReadPort } from "../src/verify/connector-read.js";
import { readAccountOf } from "../src/verify/read-account.js";
import { teamsReader } from "../src/verify/teams-read.js";

const TENANT_X = "11111111-1111-4111-8111-111111111111";
const TEAM_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TEAM_A2 = "a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2";
const TENANT_Y = "22222222-2222-4222-8222-222222222222";
const TEAM_A3 = "a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3";
const TEAM_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CHANNEL = "19:abc_DEF-1@thread.tacv2";
const MESSAGE = "1614618259349";
const HASH = "a".repeat(64);
const SENDER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const reply = (status: number, json?: unknown): BoundedRead => {
  const base = { url: null, redirects: [], addressClass: "public" as const, classified: true };
  return status >= 200 && status < 300
    ? { ...base, kind: "response", finalUrl: "x", status, body: Buffer.from(JSON.stringify(json)) }
    : { ...base, kind: "error", error: "http_error", finalUrl: "x", status };
};

describePg("connector_read port, Teams (real Postgres)", () => {
  let pgx: FreshPostgres;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  const urls: string[] = [];
  const reader = teamsReader({
    clientId: "app-id",
    clientSecret: "app-secret-for-tests",
    read: { devPrivateHosts: new Set() },
    http: {
      postForm: (url) => {
        urls.push(url);
        return Promise.resolve(reply(200, { access_token: "tok", expires_in: 3600 }));
      },
      get: (url) => {
        urls.push(url);
        const team = /teams\/([0-9a-f-]{36})\//.exec(url)?.[1] ?? "";
        return Promise.resolve(
          reply(200, {
            id: MESSAGE,
            messageType: "message",
            replyToId: null,
            createdDateTime: "2099-01-01T00:00:00.000Z",
            lastEditedDateTime: null,
            deletedDateTime: null,
            from: { user: { id: SENDER } },
            body: { contentType: "text", content: "hello" },
            channelIdentity: { teamId: team, channelId: CHANNEL },
          }),
        );
      },
    },
  });
  const port = (t: DelegatedTenant, teams: typeof reader | null = reader) =>
    connectorReadPort(
      { db: pgx.worker, key: null, read: { devPrivateHosts: new Set() }, teams },
      t.org,
    ) as (r: TeamsReadRequest) => Promise<ConnectorRead<unknown>>;
  const req = (s: StartedAction, team: string): TeamsReadRequest => ({
    provider: "teams",
    operation: "channel_message",
    params: {
      provider: "teams",
      team_id: team,
      channel_id: CHANNEL,
      body_type: "text",
      text_sha256: HASH,
      sender_id: SENDER,
    },
    action_id: s.action,
  });
  const bind = async (t: DelegatedTenant, tenant: string, teams: string[]) =>
    connectConnectorBinding(pgx.app, t.org, {
      stateHash: await connectFlow(pgx, t.org, t.user, "teams"),
      id: crypto.randomUUID(),
      userId: t.user,
      provider: "teams",
      label: "Tenant",
      host: tenant,
      objectIds: teams,
    });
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
    a = await delegatedTenant(pgx, "TmA", 1_000_000n);
    b = await delegatedTenant(pgx, "TmB", 1_000_000n);
    // A holds two teams of tenant X; B holds one team of the same tenant X (D-t5: per team, not per
    // tenant) and none of A's.
    expect(await bind(a, TENANT_X, [TEAM_A, TEAM_A2])).not.toBeNull();
    expect(await bind(b, TENANT_X, [TEAM_B])).not.toBeNull();
    // A second tenant of A: each read must name the account its team is bound to.
    expect(await bind(a, TENANT_Y, [TEAM_A3])).not.toBeNull();
  });
  afterAll(async () => {
    await pgx.close();
  });

  const liveAccount = async (t: DelegatedTenant, tenant: string) =>
    (
      await pgx.admin
        .select({ id: connectorAccounts.id })
        .from(connectorAccounts)
        .where(
          and(
            eq(connectorAccounts.orgId, t.org),
            eq(connectorAccounts.provider, "teams"),
            eq(connectorAccounts.host, tenant),
            isNull(connectorAccounts.revokedAt),
          ),
        )
    ).map((r) => r.id);

  it("each read is marked with the account its team is bound to, of A's two tenants and B's one; another org's team has no mark", async () => {
    const seen = new Set<string | null>();
    for (const [t, team, tenant] of [
      [a, TEAM_A, TENANT_X],
      [a, TEAM_A3, TENANT_Y],
      [b, TEAM_B, TENANT_X],
    ] as const) {
      const s = await startDelegated(pgx.app, t, t.keys[0]);
      await report(s, MESSAGE);
      const r = await port(t)(req(s, team));
      expect(r.result).toBe("ok");
      const [mine] = await liveAccount(t, tenant);
      expect(mine).toMatch(/^[0-9a-f-]{36}$/);
      expect(readAccountOf(r)).toBe(mine);
      seen.add(readAccountOf(r));
    }
    expect(seen.size).toBe(3);
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    await report(s, MESSAGE);
    const refused = await port(a)(req(s, TEAM_B));
    expect(refused.result).toBe("unavailable");
    expect(readAccountOf(refused)).toBeNull();
  });
});
