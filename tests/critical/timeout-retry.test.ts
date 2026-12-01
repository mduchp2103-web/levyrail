// C4 adversarial cases for the request time budget (PR #230, `service_unavailable`). A request
// that runs out of its budget gets 503 but its handler keeps running; a client that retries the
// same Idempotency-Key at once must still end with exactly one workflow and one action (no double
// execution). Real PostgreSQL 17, two tenants.
import { OpenWorkflowResponse, ProposeActionResponse } from "@levyrail/contracts";
import { expect, it } from "vitest";
import { describePg } from "../../packages/db/test/pg.js";
import { json, useApiFixture } from "./api-fixture.js";

const N = 8;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describePg("time budget + retries — C4 adversarial cases", () => {
  const fixture = useApiFixture();

  const count = async (table: "workflows" | "actions", org: string) =>
    (
      await fixture().pg.adminPool.query<{ n: number }>(
        `select count(*)::int n from ${table} where org_id = $1`,
        [org],
      )
    ).rows[0]?.n ?? 0;

  /**
   * Waits for the late handlers: a row appears, then for 1 s no other session of the test
   * database is running a statement or holding a transaction open. (The routes keep idempotency
   * on the resource row, ADR-001 §5, so there is no in-flight marker to watch.)
   */
  async function settled(table: "workflows" | "actions", org: string) {
    const deadline = Date.now() + 15_000;
    while ((await count(table, org)) === 0 && Date.now() < deadline) await pause(50);
    let quietSince = Date.now();
    while (Date.now() - quietSince < 1_000) {
      if (Date.now() > deadline) throw new Error("late handlers still running after 15 s");
      const r = await fixture().pg.adminPool.query<{ n: number }>(
        `select count(*)::int n from pg_stat_activity
          where datname = current_database() and pid <> pg_backend_pid()
            and state in ('active', 'idle in transaction', 'idle in transaction (aborted)')`,
      );
      if ((r.rows[0]?.n ?? 0) > 0) quietSince = Date.now();
      await pause(50);
    }
  }

  it("N retries of one workflow key under a 1 ms budget open exactly one workflow", async () => {
    const f = fixture();
    const slow = f.appWith(1);
    const statuses = await Promise.all(
      Array.from({ length: N }, () =>
        Promise.resolve(
          slow.request("/v1/workflows", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${f.keys.agentA}`,
              "Content-Type": "application/json",
              "Idempotency-Key": '"retry-workflow"',
            },
            body: JSON.stringify({ site_id: f.A.site }),
          }),
        ).then((r) => r.status),
      ),
    );
    expect(statuses.every((s) => [201, 503].includes(s))).toBe(true);
    expect(statuses).toContain(503); // the budget really ran out while handlers kept going
    await settled("workflows", f.A.org);
    expect(await count("workflows", f.A.org)).toBe(1);
    expect(await count("workflows", f.B.org)).toBe(0);

    // A replay inside the normal budget returns the one stored workflow.
    const replay = await f.open(f.keys.agentA, f.A.site, "retry-workflow");
    expect([200, 201]).toContain(replay.status);
    OpenWorkflowResponse.parse(await json(replay));
    expect(await count("workflows", f.A.org)).toBe(1);
  }, 60_000);

  it("N retries of one proposal key under a 1 ms budget create exactly one action", async () => {
    const f = fixture();
    const w = OpenWorkflowResponse.parse(await json(await f.open(f.keys.agentA, f.A.site, "wf")));
    const slow = f.appWith(1);
    const statuses = await Promise.all(
      Array.from({ length: N }, () =>
        Promise.resolve(
          slow.request("/v1/actions", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${f.keys.agentA}`,
              "Content-Type": "application/json",
              "Idempotency-Key": '"retry-proposal"',
            },
            body: JSON.stringify(f.proposalBody(w.workflow_id)),
          }),
        ).then((r) => r.status),
      ),
    );
    expect(statuses.every((s) => [201, 503].includes(s))).toBe(true);
    expect(statuses).toContain(503); // the budget really ran out while handlers kept going
    await settled("actions", f.A.org);
    expect(await count("actions", f.A.org)).toBe(1);
    expect(await count("actions", f.B.org)).toBe(0);

    const replay = await f.post(
      "/v1/actions",
      f.keys.agentA,
      f.proposalBody(w.workflow_id),
      "retry-proposal",
    );
    expect([200, 201]).toContain(replay.status);
    ProposeActionResponse.parse(await json(replay));
    expect(await count("actions", f.A.org)).toBe(1);
  }, 60_000);
});
