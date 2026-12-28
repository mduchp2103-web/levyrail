// F14-9 (audit, round 3), the report of a result: it locks the action and then the money it spends. When
// the database ends it because another transaction asks for them in the other order (`40P01`), nothing was
// written and the answer is the retryable `503 service_unavailable` with `Retry-After`, not `500`. The same
// report, sent again with its key, is then taken once. Two orgs: the other one reports meanwhile.
import { loadTokenKeys } from "@levyrail/actions-core";
import { createApiKey, insertPolicyVersion, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type DelegatedTenant, delegatedTenant } from "../../../packages/db/test/delegated-fixtures.js"; // prettier-ignore
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "../../../packages/db/test/pg.js"; // prettier-ignore
import { createApp } from "../src/index.js";
import { HOUR, PEPPER, call } from "./actions-harness.js";

type Ten = DelegatedTenant & { agentKey: string };

describePg("a report the database could not order is 503, nothing written (F14-9)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let a: Ten;
  let b: Ten;
  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      logger: { error: () => undefined },
      tokenKeys: loadTokenKeys({
        LEVYRAIL_TOKEN_KEYS: `k1=${Buffer.alloc(32, 7).toString("base64url")}`,
        LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
      }),
    });
    const make = async (label: string): Promise<Ten> => {
      const t = await delegatedTenant(pgx, label, 1_000_000n, { personOwner: true });
      const agent = await createApiKey(pgx.admin, t.org, ["actions:write"], { pepper: PEPPER, agentId: t.agent }); // prettier-ignore
      await withOrg(pgx.app, t.org, (tx) =>
        insertPolicyVersion(tx, {
          orgId: t.org,
          document: { schema: "levyrail.policy.v1", default: "DENY", rules: [{ id: "r", effect: "ALLOW", when: { action_type: ["custom.*"] } }] }, // prettier-ignore
          documentHash: "a".repeat(64),
          createdByUserId: t.user,
        }),
      );
      return { ...t, agentKey: agent.key };
    };
    a = await make("result-A");
    b = await make("result-B");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** An allowed action with its token. */
  const dispatched = async (t: Ten) => {
    const p = await call(app, "POST", "/v1/actions", t.agentKey, {
      type: "custom.send_note",
      payload: { text: "hello" },
      estimate: { amount_micros: "10", currency: "USD" },
      expires_at: new Date(Date.now() + HOUR).toISOString(),
    }, "p"); // prettier-ignore
    const id = ((await p.json()) as { action_id: string }).action_id;
    const r = await call(app, "POST", `/v1/actions/${id}/execution-token`, t.agentKey, {}, "t");
    return { id, token: ((await r.json()) as { execution_token: string }).execution_token };
  };
  const report = (t: Ten, x: { id: string; token: string }) =>
    call(app, "POST", `/v1/actions/${x.id}/result`, t.agentKey, {
      execution_token: x.token,
      outcome: "succeeded",
      cost: { state: "reported", items: [{ provider_id: "p", provider_request_id: `r-${x.id}`, amount_micros: "7" }] }, // prettier-ignore
    }, "r"); // prettier-ignore

  it("answers 503, writes nothing, and takes the same report a moment later", async () => {
    const [x, y] = [await dispatched(a), await dispatched(b)];
    const answer = await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local deadlock_timeout = '60s'`); // the report finds the deadlock first
      await tx.execute(sql`select 1 from budgets where org_id = ${a.org}::uuid for update`);
      const reported = Promise.resolve(report(a, x));
      const early = reported.then((r) => {
        throw new Error(`the report did not wait: ${String(r.status)}`);
      });
      const blocked = async () => {
        const waiting = sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`; // prettier-ignore
        while ((await queryRows(pgx.admin, waiting)).length === 0)
          await new Promise((r) => setTimeout(r, 10));
      };
      await Promise.race([blocked(), early]);
      expect((await report(b, y)).status).toBe(201);
      await tx.execute(sql`select 1 from actions where id = ${x.id}::uuid for update`);
      return reported;
    });
    expect([answer.status, answer.headers.get("retry-after")]).toEqual([503, "1"]);
    expect(await answer.json()).toMatchObject({ code: "service_unavailable" });
    const written = sql`select 1 from execution_reports where action_id = ${x.id}::uuid`;
    expect(await queryRows(pgx.admin, written)).toEqual([]);
    expect((await report(a, x)).status).toBe(201);
    expect((await report(a, x)).status).toBe(200);
    expect(await queryRows(pgx.admin, written)).toHaveLength(1);
  });
});
