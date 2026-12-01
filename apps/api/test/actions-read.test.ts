// LEV-002b-2: read routes and receipt JSON (docs/lev-002/api-spec.md §2.3, §2.4, §4, §5).
// Two tenants, two sites each, two agents in one org, an agency (parent) org.
import { ActionReceiptV1 } from "@levyrail/contracts/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildOpenApi } from "../src/index.js";
import { costSection } from "../src/receipt-json.js";
import { GENERIC_NOT_FOUND } from "../src/routes/actions.js";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const RANDOM = "01900000-0000-7000-8000-000000000000";

async function approvedAction() {
  const agent = await t.agentKey(t.A);
  const w = await json(
    await call(t.app, "POST", "/v1/workflows", agent, { site_id: t.A.sites[0] }, "w"),
  );
  const a = await json(
    await call(
      t.app,
      "POST",
      "/v1/actions",
      agent,
      {
        workflow_id: w.workflow_id,
        title: "Title",
        content: "Body",
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      "k",
    ),
  );
  const id = a.action_id as string;
  await call(t.app, "POST", `/v1/approvals/${id}/decision`, await t.humanKey(t.A), {
    decision: "approve",
    snapshot_hash: a.snapshot_hash,
  });
  return { id, agent };
}

describe("status and receipt routes", () => {
  it("owner agent and the org's approver read; others get the generic 404", async () => {
    const { id, agent } = await approvedAction();
    const human = await t.humanKey(t.A);
    for (const key of [agent, human]) {
      const s = await call(t.app, "GET", `/v1/actions/${id}`, key);
      expect([s.status, (await json(s)).status]).toEqual([
        200,
        { authorization: "AUTHORIZED", execution: "QUEUED", verification: "NOT_CHECKED" },
      ]);
      expect((await call(t.app, "GET", `/v1/actions/${id}/receipt`, key)).status).toBe(200);
    }
    const random = await json(await call(t.app, "GET", `/v1/actions/${RANDOM}`, human));
    expect(random).toEqual(GENERIC_NOT_FOUND);
    const others = [
      await t.agentKey(t.B),
      await t.humanKey(t.B),
      await t.agentKey(t.A, t.A.agent2),
      await t.humanKey(t.P), // agency org P, parent of A
      await t.agentKey(t.P),
    ];
    for (const key of others)
      for (const path of [`/v1/actions/${id}`, `/v1/actions/${id}/receipt`]) {
        const r = await call(t.app, "GET", path, key);
        expect([path, r.status]).toEqual([path, 404]);
        expect(await json(r)).toEqual(random);
      }
  });

  it("missing scope → 403", async () => {
    const { id } = await approvedAction();
    const noRead = await t.key(t.A.org, ["actions:write"], { agentId: t.A.agent });
    expect((await call(t.app, "GET", `/v1/actions/${id}`, noRead)).status).toBe(403);
    expect((await call(t.app, "GET", `/v1/actions/${id}/receipt`, noRead)).status).toBe(403);
  });

  it("receipt: four separate axes, approver, events in seq order, money as strings", async () => {
    const { id } = await approvedAction();
    const r = await json(
      await call(t.app, "GET", `/v1/actions/${id}/receipt`, await t.humanKey(t.A)),
    );
    expect(ActionReceiptV1.safeParse(r).success).toBe(true);
    const receipt = ActionReceiptV1.parse(r);
    expect(receipt.authorization.status).toBe("AUTHORIZED");
    expect(receipt.authorization.approval?.approver).toEqual({
      user_id: t.A.user,
      display_name: "Approver A",
    });
    expect(receipt.execution).toMatchObject({
      status: "QUEUED",
      reconciliation_pending: false,
      manual_check_required: false,
      attempts: [],
    });
    expect(receipt.verification).toEqual({
      status: "NOT_CHECKED",
      planned_checks: ["rest_readback", "public_url"],
      results: [],
    });
    expect(receipt.cost.lines).toEqual([
      {
        kind: "publish",
        operation_id: null,
        cost_status: "NOT_APPLICABLE",
        amount: { state: "not_applicable", note: "no_per_publish_fee" },
      },
    ]);
    expect(receipt.cost.total).toEqual({ state: "known", amount_micros: "0" });
    expect(receipt.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(receipt.events.map((e) => `${e.axis}:${e.to}`)).toEqual([
      "authorization:AUTHORIZED",
      "execution:QUEUED",
    ]);
  });
});

describe("cost section", () => {
  it("a pending line is never 0 and makes the total pending; amounts are strings", () => {
    const c = costSection("USD", [
      {
        kind: "generation",
        operationId: RANDOM,
        costStatus: "PENDING",
        amount: { state: "pending", reservedMicros: 120_000n },
      },
      {
        kind: "generation",
        operationId: RANDOM,
        costStatus: "METERED",
        amount: { state: "known", micros: 8_341n, basis: "provider_usage" },
      },
      {
        kind: "publish",
        operationId: null,
        costStatus: "NOT_APPLICABLE",
        amount: { state: "not_applicable", note: "no_per_publish_fee" },
      },
    ]);
    expect(c.lines[0]?.amount).toEqual({ state: "pending", reserved_micros: "120000" });
    expect(c.lines[0]?.amount).not.toHaveProperty("amount_micros");
    expect(c.lines[1]?.amount).toEqual({
      state: "known",
      amount_micros: "8341",
      basis: "provider_usage",
    });
    expect(c.total).toEqual({ state: "pending", known_micros: "8341" });
    const numbers = JSON.stringify(c).match(/"[a-z_]*micros":\s*-?\d/g);
    expect(numbers).toBeNull();
  });

  it("every *_micros property in the OpenAPI schemas is a string", () => {
    const found: string[] = [];
    const walk = (node: unknown, path: string) => {
      if (typeof node !== "object" || node === null) return;
      for (const [k, v] of Object.entries(node)) {
        if (k.endsWith("_micros")) {
          found.push(path + k);
          expect([path + k, (v as { type?: string }).type]).toEqual([path + k, "string"]);
        }
        walk(v, `${path}${k}.`);
      }
    };
    walk((buildOpenApi() as { components: unknown }).components, "");
    expect(found.length).toBeGreaterThan(0);
  });
});
