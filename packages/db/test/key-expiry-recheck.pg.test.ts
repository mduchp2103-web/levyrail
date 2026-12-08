// REAL POSTGRES: the two functions that check the agent key again inside the database
// (issue_execution_token of 0052, report_execution_result of 0056) treat an expired trial key
// like a revoked one (migration 0076; ADR-005 §10; C4 on #892). Two tenants.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, issueExecutionToken, withOrg } from "../src/index.js";
import { hex } from "./action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";

describePg("an expired trial key in the key re-checks of the database (0076)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, DelegatedTenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) ten[k] = await delegatedTenant(pgx, k, 1_000_000n);
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A trial key of tenant k's agent that expires `left` from now (negative: it has expired). */
  const trialKey = async (k: K, left: string) => {
    const tag = `kx${(++n).toString(16).padStart(6, "0")}`;
    const rows = await queryRows<{ id: string }>(
      pgx.admin,
      sql`with t as (select statement_timestamp() + ${left}::interval - interval '24 hours' as created_at)
          insert into api_keys (id, org_id, prefix, secret_hash, scopes, agent_id, created_at, expires_at)
          select gen_random_uuid(), ${ten[k].org}::uuid, ${`lr_test_${tag}`}, ${hex(tag)},
                 array['actions:write'], ${ten[k].agent}::uuid, t.created_at,
                 t.created_at + interval '24 hours' from t returning id`,
    );
    return rows[0]?.id ?? "";
  };
  const issue = (k: K, actionId: string, apiKeyId: string) =>
    withOrg(app, ten[k].org, (tx) =>
      issueExecutionToken(tx, {
        actionId,
        tokenId: crypto.randomUUID(),
        apiKeyId,
        kid: "k1",
        tokenHash: hex(`token:${String(++n)}`),
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${String(n)}`,
      }),
    );
  const tokens = (k: K) =>
    queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from execution_tokens where org_id = ${ten[k].org}::uuid`,
    ).then((r) => r[0]?.n ?? -1);

  it("no execution token for an expired key: the generic answer, nothing written; a live trial key gets one", async () => {
    for (const k of ["A", "B"] as const) {
      const expired = await trialKey(k, "-1 hour");
      const live = await trialKey(k, "1 hour");
      const waiting = await startDelegated(app, ten[k], ten[k].keys[0], { token: false });
      const before = await tokens(k);
      await expectDbError(issue(k, waiting.action, expired), /action_not_found: no such action/);
      expect(await tokens(k)).toBe(before);
      await issue(k, waiting.action, live);
      expect(await tokens(k)).toBe(before + 1);
    }
  });

  it("no result report under a key that expired after the token was issued; nothing is written", async () => {
    // Live for two more seconds: the action is proposed, approved and gets its token in time.
    const soon = await trialKey("A", "2 seconds");
    const started = await startDelegated(app, ten.A, soon);
    const control = await startDelegated(app, ten.A, await trialKey("A", "1 hour"));
    const other = await startDelegated(app, ten.B, await trialKey("B", "1 hour"));
    await new Promise((r) => setTimeout(r, 2100));
    await expectDbError(
      reportDelegated(app, started, "succeeded"),
      /action_not_found: no such action/,
    );
    expect(
      await queryRows(
        pgx.admin,
        sql`select 1 from execution_reports where action_id = ${started.action}::uuid`,
      ),
    ).toEqual([]);
    expect(
      await queryRows<{ execution_status: string }>(
        pgx.admin,
        sql`select execution_status from actions where id = ${started.action}::uuid`,
      ),
    ).toEqual([{ execution_status: "DISPATCHING" }]);
    // A key that has not expired, in the same org and in the other, reports as before.
    expect((await reportDelegated(app, control, "succeeded")).outcome).toBe("succeeded");
    expect((await reportDelegated(app, other, "failed")).outcome).toBe("failed");
  });
});
