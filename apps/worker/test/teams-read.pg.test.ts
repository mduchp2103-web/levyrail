// REAL POSTGRES: the Teams case of the worker's `connector_read` port (ADR-030 §2.2, §2.4). Two
// tenants of Microsoft, two orgs, three teams. The tenant and the team come only from the org's
// own live binding (`connect_connector_binding()`), read as the worker role under `withOrg`.
// The Graph side is a recording stub, so the test proves what would be sent and to which tenant.
import type { ConnectorRead, TeamsReadRequest } from "@levyrail/connectors-verified";
import type { BoundedRead } from "@levyrail/bounded-http";
import {
  connectConnectorBinding,
  reportExecutionResult,
  revokeConnectorAccount,
  withOrg,
} from "@levyrail/db";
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
import { teamsReader } from "../src/verify/teams-read.js";

const TENANT_X = "11111111-1111-4111-8111-111111111111";
const TENANT_Y = "22222222-2222-4222-8222-222222222222";
const TEAM_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TEAM_A2 = "a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2";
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
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("reads the org's own team with the tenant of its account, the token time and the reported id from Levyrail's records", async () => {
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    await report(s, MESSAGE);
    urls.length = 0;
    const r = await port(a)(req(s, TEAM_A));
    expect(r.result).toBe("ok");
    if (r.result !== "ok") return;
    expect(r.context.reported_object_id).toBe(MESSAGE);
    expect(r.objects).toHaveLength(1);
    expect(urls).toEqual([
      `https://login.microsoftonline.com/${TENANT_X}/oauth2/v2.0/token`,
      `https://graph.microsoft.com/v1.0/teams/${TEAM_A}/channels/${CHANNEL}/messages/${MESSAGE}`,
    ]);
  });

  it("per team, across orgs sharing one tenant: A cannot read B's team, nor B A's, and nothing is sent", async () => {
    const sa = await startDelegated(pgx.app, a, a.keys[0]);
    await report(sa, MESSAGE);
    const sb = await startDelegated(pgx.app, b, b.keys[0]);
    await report(sb, MESSAGE);
    urls.length = 0;
    const none = { result: "unavailable", code: "no_credential" };
    expect(await port(a)(req(sa, TEAM_B))).toEqual(none);
    expect(await port(b)(req(sb, TEAM_A))).toEqual(none);
    expect(await port(b)(req(sb, TEAM_A2))).toEqual(none);
    expect(urls).toHaveLength(0);
    // each reads its own
    expect((await port(b)(req(sb, TEAM_B))).result).toBe("ok");
    expect((await port(a)(req(sa, TEAM_A2))).result).toBe("ok");
  });

  it("a team nobody bound, and a revoked account's team, are not read", async () => {
    const t = await delegatedTenant(pgx, "TmC", 1_000_000n);
    const tenant = TENANT_Y;
    const team = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const account = await bind(t, tenant, [team]);
    const s = await startDelegated(pgx.app, t, t.keys[0]);
    await report(s, MESSAGE);
    urls.length = 0;
    expect(await port(t)(req(s, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"))).toEqual({
      result: "unavailable",
      code: "no_credential",
    });
    expect(urls).toHaveLength(0);
    expect((await port(t)(req(s, team))).result).toBe("ok");
    if (account === null) throw new Error("no account");
    await revokeConnectorAccount(pgx.app, t.org, { accountId: account.id, userId: t.user });
    urls.length = 0;
    expect(await port(t)(req(s, team))).toEqual({ result: "unavailable", code: "no_credential" });
    expect(urls).toHaveLength(0);
  });

  it("no verifier app configured ends no_credential; an action with no token, or of another org, is not read", async () => {
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    urls.length = 0;
    expect(await port(a, null)(req(s, TEAM_A))).toEqual({
      result: "unavailable",
      code: "no_credential",
    });
    const none = await startDelegated(pgx.app, a, a.keys[0], { token: false });
    expect(await port(a)(req(none, TEAM_A))).toEqual({
      result: "unavailable",
      code: "read_failed",
    });
    const sb = await startDelegated(pgx.app, b, b.keys[0]);
    expect(await port(a)(req(sb, TEAM_A))).toEqual({ result: "unavailable", code: "read_failed" });
    expect(urls).toHaveLength(0);
  });
});
