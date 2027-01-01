// REAL POSTGRES: the Teams verify-only read never picks one of two live bindings of one team (the
// database allows the same team id under two Microsoft tenants of one org): it is read for no one,
// before anything is sent, as `connectorAccountForTeam` answers none. Two tenants, A and B.
import { randomBytes, randomUUID } from "node:crypto";
import type {
  ConnectorRead,
  ConnectorReadRequest,
  TeamsReadRequest,
} from "@levyrail/connectors-verified";
import { connectConnectorBinding } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import { connectFlow } from "../../../packages/db/test/connector-flow-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { type ConnectorReadDeps, connectorReadPort } from "../src/verify/connector-read.js";
import type { discordReader } from "../src/verify/discord-read.js";
import type { teamsReader } from "../src/verify/teams-read.js";
import { PROVIDER_HOSTS, providerLookup, startConnectorSite } from "./connector-site.js";

const SINCE = "2027-01-15T07:00:00.000Z";
const TEAM_D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const TEAM_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TENANT_U = "55555555-5555-4555-8555-555555555555";
const TENANT_V = "66666666-6666-4666-8666-666666666666";

describePg("Teams verify-only read: two live bindings of one team", () => {
  let pgx: FreshPostgres;
  let site: Awaited<ReturnType<typeof startConnectorSite>>;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  const key = { id: "k1", key: randomBytes(32) };
  const calls: unknown[] = [];
  const fake = { read: (_req: unknown, ctx: { tokenIssuedAt: string; reported: string | null }) => {
    calls.push(ctx);
    return Promise.resolve({
      result: "ok",
      context: { token_issued_at: ctx.tokenIssuedAt, reported_object_id: ctx.reported },
      objects: [],
      truncated: false,
    });
  } }; // prettier-ignore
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
    discord: fake as unknown as ReturnType<typeof discordReader>,
    teams: fake as unknown as ReturnType<typeof teamsReader>,
  });
  const call = (t: DelegatedTenant, req: TeamsReadRequest): Promise<ConnectorRead<unknown>> =>
    (connectorReadPort(deps(), t.org) as (r: ConnectorReadRequest) => Promise<ConnectorRead<unknown>>)(req); // prettier-ignore
  const bind = async (t: DelegatedTenant, host: string, teams: string[]) => {
    const r = await connectConnectorBinding(pgx.app, t.org, {
      stateHash: await connectFlow(pgx, t.org, t.user, "teams"),
      id: randomUUID(),
      userId: t.user,
      provider: "teams",
      label: "Bound",
      host,
      objectIds: teams,
    });
    if (r === null) throw new Error("binding refused");
    return r.id;
  };
  /** A verification of `t`, still reading, pinned to `accountId` (set-up past its guard). */
  const verification = async (t: DelegatedTenant, accountId: string) => {
    const id = randomUUID();
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`
      insert into verifications (id, org_id, created_by_user_id, type, provider, account_id,
        object_id, since, tier, wait, idempotency_key, request_sha256, expected_sha256, state,
        created_at)
      values (${id}::uuid, ${t.org}::uuid, ${t.user}::uuid, 'teams.post_message', 'teams',
        ${accountId}::uuid, '1614618259349', ${SINCE}::timestamptz, 'lite', 'async',
        ${`k-${id}`}, ${"a".repeat(64)}, ${"b".repeat(64)}, 'reading', now())`);
    });
    return id;
  };
  const req = (v: string, team: string): TeamsReadRequest => ({
    provider: "teams",
    operation: "channel_message",
    params: {
      provider: "teams",
      team_id: team,
      channel_id: "19:abc_DEF-1@thread.tacv2",
      body_type: "text",
      text_sha256: "a".repeat(64),
      sender_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    },
    verification_id: v,
  });

  beforeAll(async () => {
    pgx = await freshPostgres();
    site = await startConnectorSite();
    a = await delegatedTenant(pgx, "TtA", 1_000_000n);
    b = await delegatedTenant(pgx, "TtB", 1_000_000n);
  });
  afterAll(async () => {
    await site.close();
    await pgx.close();
  });

  it("one team live under two tenants of A is read for no one, never one picked; B's team still reads", async () => {
    const u = await bind(a, TENANT_U, [TEAM_D]);
    await bind(a, TENANT_V, [TEAM_D]);
    expect(await call(a, req(await verification(a, u), TEAM_D))).toEqual({
      result: "unavailable",
      code: "no_credential",
    });
    expect(calls).toEqual([]);
    expect(site.seen).toEqual([]);
    const bo = await bind(b, TENANT_U, [TEAM_B]);
    expect((await call(b, req(await verification(b, bo), TEAM_B))).result).toBe("ok");
    expect(calls).toHaveLength(1);
  });
});
