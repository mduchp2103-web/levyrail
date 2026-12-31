// REAL POSTGRES: the verify job of a delegated `discord.post_message` and `teams.post_message`
// through the worker's DEFAULT registry (ADR-029, ADR-030), from the stored plan to the stored
// result. No org has a bound guild or tenant, so the read is `no_credential` and the action stays
// UNKNOWN with no evidence key, never VERIFIED. Two tenants, two sites each; nothing is sent.
import { randomBytes } from "node:crypto";
import { actionSnapshot } from "@levyrail/actions-core";
import type { BoundedRead } from "@levyrail/bounded-http";
import type { Json } from "@levyrail/contracts";
import {
  type ClaimedJob,
  type Db,
  actionSnapshots,
  actions,
  apiKeys,
  budgets,
  claimJobs,
  connectConnectorBinding,
  connectorAccounts,
  costReservations,
  issueExecutionToken,
  modelOperations,
  reportExecutionResult,
  verificationResults,
  withOrg,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { DEFAULT_REGISTRY } from "../src/index.js";
import { discordReader } from "../src/verify/discord-read.js";
import { teamsReader } from "../src/verify/teams-read.js";
import { runVerify } from "../src/verify/index.js";
import {
  T0,
  type Tenant,
  authorize,
  hex,
  tenant,
} from "../../../packages/db/test/action-fixtures.js";
import { connectFlow } from "../../../packages/db/test/connector-flow-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { PROVIDER_HOSTS, providerLookup, startConnectorSite } from "./connector-site.js";

type K = "A" | "B";

describePg("verify job of a delegated Discord or Teams message: no binding (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let site: Awaited<ReturnType<typeof startConnectorSite>>;
  const ten = {} as Record<K, Tenant & { budget: string; key: string }>;
  const registry = DEFAULT_REGISTRY;
  const key = { id: "k1", key: randomBytes(32) };
  /** Every request a configured reader would make: a bound org's read must reach it, an unbound one never. */
  const sent: string[] = [];
  const down = (url: string): Promise<BoundedRead> => {
    sent.push(url);
    return Promise.resolve({
      url: null,
      redirects: [],
      addressClass: "public",
      classified: true,
      kind: "error",
      error: "http_error",
      finalUrl: "x",
      status: 500,
    });
  };
  // The verifier is configured, so a missing binding, not a missing bot, is what the tests exercise.
  const discord = discordReader({
    botToken: "bot-token-for-tests-only-0000",
    botUserId: "555555555555555555",
    read: { devPrivateHosts: new Set() },
    get: down,
  });
  const teams = teamsReader({
    clientId: "app-id",
    clientSecret: "app-secret-for-tests",
    read: { devPrivateHosts: new Set() },
    http: { postForm: down, get: down },
  });
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    site = await startConnectorSite();
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, `Cv${k}`);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 2, org));
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: 100_000_000n })
        .returning();
      const [apiKey] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: org,
          prefix: `lr_test_cv00000${k.toLowerCase()}`,
          secretHash: hex(`cv${k}`),
          scopes: ["actions:write"],
          agentId: t.agent,
        })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "", key: apiKey?.id ?? "" };
    }
    // Org A is bound, but to a guild and a team the plans below do not name: a bound org is not a
    // licence to read another's, and B has no binding at all.
    const id = crypto.randomUUID();
    await pgx.admin.insert(connectorAccounts).values({
      id,
      orgId: ten.A.org,
      provider: "discord",
      label: "Guild",
      host: "999999999999999999",
      credentialRef: `connector/${id}`,
      createdByUserId: ten.A.user,
    });
    await connectConnectorBinding(pgx.app, ten.A.org, {
      stateHash: await connectFlow(pgx, ten.A.org, ten.A.user, "teams"),
      id: crypto.randomUUID(),
      userId: ten.A.user,
      provider: "teams",
      label: "Tenant",
      host: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      objectIds: ["eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"],
    });
  });
  afterAll(async () => {
    await site.close();
    await pgx.close();
  });
  beforeEach(() => {
    sent.length = 0;
    site.seen.length = 0;
    site.routes.clear();
  });

  const deps = () => ({
    db: pgx.worker,
    reader: null as never, // a generic action never reads a CMS
    now: () => new Date(),
    registry,
    connector: { key, devPort: site.port, discord, teams },
    publicCheck: {
      devPrivateHosts: new Set<string>(PROVIDER_HOSTS),
      ca: site.ca,
      lookup: providerLookup,
      env: { LEVYRAIL_ENV: "development" },
    },
  });

  /** A delegated action as the generic propose stores it, approved, with its hold. */
  async function proposed(k: K, type: string, payload: Record<string, Json>, plan?: string[]) {
    const t = ten[k];
    const name = `c${String(++n)}`;
    const adapter = registry.resolve(type, "delegated");
    if ("refused" in adapter) throw new Error(adapter.refused);
    const prepared = adapter.prepare(payload);
    const { snapshot, hash } = actionSnapshot({
      action_type: type,
      execution_mode: "delegated",
      org_id: t.org,
      agent_id: t.agent,
      payload_schema: prepared.payload_schema,
      payload: prepared.payload,
      target: prepared.target,
      estimate: {
        state: "known",
        amount_micros: "1000",
        currency: "USD",
        basis: "customer_estimate",
      },
      expires_at: new Date(T0.getTime() + 3_600_000).toISOString(),
    });
    return withOrg(app, t.org, async (tx) => {
      const [a] = await tx
        .insert(actions)
        .values({
          orgId: t.org,
          type,
          agentId: t.agent,
          apiKeyId: t.key,
          idempotencyKey: name,
          fingerprint: hex(name),
          targetKind: "generic",
          executionMode: "delegated",
          plannedChecks: plan ?? adapter.verification_plan(snapshot).map((c) => c.check),
          snapshotSchema: snapshot.schema,
          snapshotHash: hash,
          expiresAt: new Date(T0.getTime() + 3_600_000),
        })
        .returning();
      if (a === undefined) throw new Error("no action");
      await tx.insert(actionSnapshots).values({
        orgId: t.org,
        actionId: a.id,
        schemaVersion: snapshot.schema,
        content: snapshot,
        hash,
      });
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: t.org,
          kind: "action",
          actionId: a.id,
          currency: "USD",
          costCapMicros: 1_000n,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: t.org,
        budgetId: t.budget,
        operationId: op?.id ?? "",
        amountMicros: 1_000n,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      await authorize(tx, t, a);
      return a.id;
    });
  }
  /** Token, then a live `succeeded` report that asks for verification; returns the verify job. */
  async function reported(
    k: K,
    action: string,
    externalActionId: string | null = null,
  ): Promise<ClaimedJob> {
    const t = ten[k];
    const tokenId = crypto.randomUUID();
    const tokenHash = hex(`token:${action}`);
    await withOrg(app, t.org, (tx) =>
      issueExecutionToken(tx, {
        actionId: action,
        tokenId,
        apiKeyId: t.key,
        kid: "k1",
        tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${action}`,
      }),
    );
    await withOrg(app, t.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: action,
        tokenId,
        tokenHash,
        apiKeyId: t.key,
        outcome: "succeeded",
        externalActionId,
        cost: { state: "reported", items: [] },
        idempotencyKey: `report:${action}`,
        fingerprint: hex(`report:${action}`),
        verify: true,
      }),
    );
    const [job] = (await claimJobs(app, new Date(Date.now() + 1_000), 60, 100, ["verify"])).filter(
      (j) => j.actionId === action,
    );
    if (job === undefined) throw new Error("no verify job");
    return job;
  }
  const HASH = "a".repeat(64);
  const PAYLOADS: Record<string, Record<string, Json>> = {
    "discord.post_message": {
      guild_id: "100000000000000001",
      channel_id: "200000000000000001",
      text_sha256: HASH,
      summary: "Weekly report announced",
    },
    "teams.post_message": {
      team_id: "fbe2bf47-16c8-47cf-b4a5-4b9b187c508b",
      channel_id: "19:4a95f7d8db4c4e7fae857bcebe0623e6@thread.tacv2",
      body_type: "text",
      text_sha256: HASH,
      sender_id: "8ea0e38b-efb3-4757-924a-5f94061cf8c2",
      summary: "Weekly report announced",
    },
  };
  const state = async (id: string) =>
    (
      await queryRows<{ v: string; level: string | null }>(
        pgx.admin,
        sql`select verification_status as v, evidence_level as level from actions where id = ${id}`,
      )
    )[0];
  const rows = (id: string) =>
    pgx.admin.select().from(verificationResults).where(eq(verificationResults.actionId, id));
  const keys = (org: string) =>
    queryRows<{ object_id: string }>(
      pgx.admin,
      sql`select object_id from connector_evidence_keys where org_id = ${org}`,
    );

  it("the plan is built: the stored action plans its one connector_read", async () => {
    for (const k of ["A", "B"] as const)
      for (const type of Object.keys(PAYLOADS)) {
        const id = await proposed(k, type, PAYLOADS[type] ?? {});
        const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, id));
        expect(a?.plannedChecks, `${k} ${type}`).toEqual(["connector_read"]);
      }
  });

  it("no binding for the plan's guild or team: UNKNOWN with no_credential, no evidence key, nothing sent, in both orgs", async () => {
    for (const k of ["A", "B"] as const)
      for (const [type, payload] of Object.entries(PAYLOADS)) {
        const id = await proposed(k, type, payload, ["connector_read"]);
        const job = await reported(
          k,
          id,
          type === "teams.post_message" ? "1614618259349" : "300000000000000001",
        );
        expect(await runVerify(deps(), job), `${k} ${type}`).toBe("UNKNOWN");
        const [row] = await rows(id);
        expect(row, `${k} ${type}`).toMatchObject({ check: "connector_read", result: "unknown" });
        expect(row?.evidence).toMatchObject({ verdict: "unknown", error: "no_credential" });
        expect(await state(id)).toEqual({ v: "UNKNOWN", level: "self_reported" });
      }
    // Neither the verifier bot nor the verifier app made one request for any of the four actions.
    expect(sent).toEqual([]);
    expect(site.seen).toEqual([]);
    expect(await keys(ten.A.org)).toEqual([]);
    expect(await keys(ten.B.org)).toEqual([]);
  });
});
