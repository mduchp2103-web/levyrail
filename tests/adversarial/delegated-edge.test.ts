import { createHash } from "node:crypto";
import { ExecutionTokenResponse, ProposeGenericActionResponse } from "@levyrail/contracts/api";
import {
  budgets,
  costReservations,
  createApiKey,
  executionTokens,
  insertPolicyVersion,
  reportExecutionResult,
  setKillSwitch,
  withOrg,
} from "@levyrail/db";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { loadTokenKeys } from "../../packages/actions-core/src/execution-token.js";
import { describePg, type Side, useFixture } from "./fixture.js";

const pepper = "edge-fixture-pepper".repeat(3);
const cap = 9_007_199_254_740_993n;
const signingKeys = loadTokenKeys({
  LEVYRAIL_TOKEN_KEYS: `edge=${Buffer.alloc(32, 7).toString("base64url")}`,
  LEVYRAIL_TOKEN_ACTIVE_KID: "edge",
});

describePg("delegated actions across the API and PostgreSQL", () => {
  const fixture = useFixture();

  async function setup() {
    const { pg, tenants } = fixture();
    const app = createApp({ db: pg.app, apiKey: { pepper }, tokenKeys: signingKeys });
    async function prepareTenant(side: Side) {
      const t = tenants[side];
      await pg.admin.insert(budgets).values({ orgId: t.org, currency: "USD", limitMicros: cap });
      await withOrg(pg.app, t.org, (tx) =>
        insertPolicyVersion(tx, {
          orgId: t.org,
          document: {
            schema: "levyrail.policy.v1",
            default: "REQUIRE_APPROVAL",
            rules: [{ id: "allow-notes", effect: "ALLOW", when: { action_type: ["custom.*"] } }],
          },
          documentHash: "a".repeat(64),
          createdByUserId: t.user,
        }),
      );
      return (await createApiKey(pg.admin, t.org, ["actions:write"], { pepper, agentId: t.agent }))
        .key;
    }

    const [A, B] = await Promise.all([prepareTenant("A"), prepareTenant("B")]);
    const bearer = { A, B };
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const post = (side: Side, path: string, body: unknown, key?: string) =>
      app.request(path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bearer[side]}`,
          "Content-Type": "application/json",
          ...(key === undefined ? {} : { "Idempotency-Key": `"${key}"` }),
        },
        body: JSON.stringify(body),
      });
    const propose = (side: Side, key: string, estimate: bigint) =>
      post(
        side,
        "/v1/actions",
        {
          type: "custom.send_note",
          payload: { text: key },
          estimate: { amount_micros: estimate.toString(), currency: "USD" },
          expires_at: expiresAt,
        },
        key,
      );
    const token = (side: Side, actionId: string, key: string, ttl: number) =>
      post(side, `/v1/actions/${actionId}/execution-token`, { ttl_seconds: ttl }, key);
    const holds = (side: Side) =>
      withOrg(pg.app, tenants[side].org, (tx) =>
        tx
          .select({ amount: costReservations.amountMicros, status: costReservations.status })
          .from(costReservations),
      );
    return { pg, tenants, propose, token, post, holds };
  }

  it("serializes reservations at a bigint boundary and returns capacity after cancel", async () => {
    const { propose, post, holds } = await setup();
    const [first, second, peer] = await Promise.all([
      propose("A", "first", cap),
      propose("A", "second", 1n),
      propose("B", "first", cap),
    ]);
    expect([first.status, second.status].sort()).toEqual([201, 409]);
    expect(peer.status).toBe(201);

    const winner = first.status === 201 ? first : second;
    const loser = first.status === 409 ? first : second;
    expect(await loser.json()).toMatchObject({ code: "budget_exceeded" });
    const { action_id } = ProposeGenericActionResponse.parse(await winner.json());
    const held = first.status === 201 ? cap : 1n;
    expect(await holds("A")).toEqual([{ amount: held, status: "RESERVED" }]);
    expect(await holds("B")).toEqual([{ amount: cap, status: "RESERVED" }]);

    const cancelled = await post("A", `/v1/actions/${action_id}/cancel`, { reason: "Withdrawn" });
    expect(cancelled.status).toBe(200);
    expect(await propose("A", "replacement", cap)).toHaveProperty("status", 201);
    expect(await holds("A")).toEqual(
      expect.arrayContaining([
        { amount: held, status: "RELEASED" },
        { amount: cap, status: "RESERVED" },
      ]),
    );
    expect(await holds("A")).toHaveLength(2);
    expect(await holds("B")).toEqual([{ amount: cap, status: "RESERVED" }]);
  });

  it("converges on one token for concurrent identical requests and fences revocation by org", async () => {
    const { pg, tenants, propose, token, holds } = await setup();
    const [a, b] = await Promise.all([propose("A", "start", 1n), propose("B", "start", 1n)]);
    expect([a.status, b.status]).toEqual([201, 201]);
    const A = ProposeGenericActionResponse.parse(await a.json());
    const B = ProposeGenericActionResponse.parse(await b.json());
    const [first, second, peer] = await Promise.all([
      token("A", A.action_id, "issue", 300),
      token("A", A.action_id, "issue", 300),
      token("B", B.action_id, "issue", 300),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 201]);
    expect(peer.status).toBe(201);
    const issued = ExecutionTokenResponse.parse(await first.json());
    expect(await second.json()).toEqual(issued);
    expect(issued.snapshot_hash).toBe(A.snapshot_hash);

    await setKillSwitch(pg.app, tenants.A.org, {
      userId: tenants.A.user,
      scope: "org",
      apiKeyId: null,
      state: "on",
      reason: "Pause",
    });
    for (const [side, action] of [
      ["A", A],
      ["B", B],
    ] as const) {
      const rows = await withOrg(pg.app, tenants[side].org, (tx) =>
        tx
          .select({ actionId: executionTokens.actionId, revokedAt: executionTokens.revokedAt })
          .from(executionTokens),
      );
      expect(rows.map((row) => row.actionId)).toEqual([action.action_id]);
      expect(rows[0]?.revokedAt instanceof Date).toBe(side === "A");
      expect(await holds(side)).toEqual([{ amount: 1n, status: "PENDING" }]);
    }
    const duplicate = await token("A", A.action_id, "other", 300);
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ code: "token_already_issued" });
    const replay = await token("A", A.action_id, "issue", 600);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(issued);

    const events = await pg.adminPool.query<{ source: string }>(
      "select source from action_events where action_id = $1 and axis = 'execution'",
      [A.action_id],
    );
    expect(events.rows).toEqual([{ source: "token" }]);
  });

  it("keeps the original expiry on a replay and applies the expiry transition once", async () => {
    const { pg, tenants, propose, token, holds } = await setup();
    const proposal = await propose("A", "short-lived", 1n);
    expect(proposal.status).toBe(201);
    const { action_id } = ProposeGenericActionResponse.parse(await proposal.json());
    const response = await token("A", action_id, "short-token", 3);
    expect(response.status).toBe(201);
    const issued = ExecutionTokenResponse.parse(await response.json());
    await pg.adminPool.query(
      "select pg_sleep(greatest(0, extract(epoch from $1::timestamptz - clock_timestamp())))",
      [issued.expires_at],
    );

    const replay = await token("A", action_id, "short-token", 600);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(issued);

    // Use the migrated function as the application role, with the current tenant selected.
    const client = await pg.adminPool.connect();
    try {
      await client.query("begin");
      await client.query("set local role levyrail_app");
      await client.query("select set_config('app.org_id', $1, true)", [tenants.A.org]);
      for (const outcome of ["expired", "noop"]) {
        const { rows } = await client.query<{ result: string }>(
          "select expire_execution_token($1) as result",
          [action_id],
        );

        expect(rows).toEqual([{ result: outcome }]);
      }
      await client.query("commit");
    } finally {
      await client.query("rollback");
      client.release();
    }

    const events = await pg.adminPool.query<{ source: string; reason: string }>(
      "select source, reason from action_events where action_id = $1 and to_status = 'UNKNOWN'",
      [action_id],
    );
    expect(events.rows).toEqual([{ source: "token_expiry", reason: "token_expired" }]);
    expect(await holds("A")).toEqual([{ amount: 1n, status: "PENDING" }]);
    expect(await holds("B")).toEqual([]);
  }, 15_000);

  it("meters a valid result at bigint precision and scopes provider request IDs to the org", async () => {
    const { pg, tenants, propose, token, holds } = await setup();
    const amount = cap - 1n;
    await Promise.all(
      (["A", "B"] as const).map(async (side) => {
        const proposal = await propose(side, "reportable-action", cap);
        expect(proposal.status).toBe(201);
        const { action_id } = ProposeGenericActionResponse.parse(await proposal.json());
        const response = await token(side, action_id, "issue-for-report", 300);
        expect(response.status).toBe(201);
        const issued = ExecutionTokenResponse.parse(await response.json());
        const org = tenants[side].org;
        const result = await withOrg(pg.app, org, async (tx) => {
          const [binding] = await tx
            .select({ id: executionTokens.id, keyId: executionTokens.apiKeyId })
            .from(executionTokens);
          if (!binding) throw new Error("Missing execution token binding");
          return reportExecutionResult(tx, {
            actionId: action_id,
            tokenId: binding.id,
            tokenHash: createHash("sha256").update(issued.execution_token).digest("hex"),
            apiKeyId: binding.keyId,
            outcome: "succeeded",
            externalActionId: null,
            cost: {
              state: "reported",
              items: [
                {
                  provider: "notes",
                  providerRequestId: "same-request",
                  amountMicros: String(amount),
                },
              ],
            },
            idempotencyKey: "report",
            fingerprint: "b".repeat(64),
          });
        });
        expect(result).toMatchObject({
          executionStatus: "SUCCEEDED",
          late: false,
          usage: [{ status: "recorded" }],
        });
        expect(await holds(side)).toEqual([{ amount: cap, status: "METERED" }]);
        const entries = await pg.adminPool.query<{ amount: string }>(
          "select amount_num::text as amount from cost_entries where org_id = $1 and kind = 'metered'",
          [org],
        );
        expect(entries.rows).toEqual([{ amount: String(amount) }]);
        expect(await propose(side, "exact-remainder", 1n)).toHaveProperty("status", 201);
        const above = await propose(side, "above-limit", 1n);
        expect(above.status).toBe(409);
        expect(await above.json()).toMatchObject({ code: "budget_exceeded" });
      }),
    );
  });

  it("exposes only the intended privileges for reports, observations and tokens", async () => {
    const { pg } = fixture();
    const { rows } = await pg.adminPool.query(`
      select
        has_column_privilege('levyrail_app', 'execution_tokens', 'token_hash', 'SELECT') as hash_read,
        has_table_privilege('levyrail_app', 'execution_tokens', 'INSERT,UPDATE,DELETE') as token_write,
        has_table_privilege('levyrail_app', 'execution_reports', 'SELECT') as report_read,
        has_table_privilege('levyrail_app', 'execution_reports', 'INSERT,UPDATE,DELETE') as report_write,
        has_table_privilege('levyrail_app', 'action_observations', 'INSERT') as observation_append,
        has_table_privilege('levyrail_app', 'action_observations', 'UPDATE,DELETE,TRUNCATE') as observation_mutate
    `);
    expect(rows).toEqual([
      {
        hash_read: false,
        token_write: false,
        report_read: true,
        report_write: false,
        observation_append: true,
        observation_mutate: false,
      },
    ]);
  });
});
