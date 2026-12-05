// REAL POSTGRES, the runtime role (docs/lev-004/spec.md §9.1, "the receipt bullet";
// docs/lev-012/spec-generic-read.md §2 item 6): the cost line of a delegated action in its
// receipt, through the routes. The four values stay apart, a held amount is never shown as 0,
// an unknown outcome keeps its hold until a person settles it, and a tenant sees only its own
// figures. Two tenants, two agents each, one budget each.
import { randomUUID } from "node:crypto";
import { loadTokenKeys } from "@levyrail/actions-core";
import { ActionReceiptV1 } from "@levyrail/contracts/api";
import {
  actionAgents,
  budgets,
  createApiKey,
  insertPolicyVersion,
  modelOperations,
  settleUnknown,
  users,
  withOrg,
} from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { createApp } from "../src/index.js";

const PEPPER = "p".repeat(40);
const ESTIMATE = "250000";

describePg("the cost line of a delegated action in its receipt (real Postgres)", () => {
  let pg: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  type Tenant = { org: string; user: string; agents: [string, string]; keys: [string, string] };
  let A: Tenant;
  let B: Tenant;

  const tenant = async (name: string): Promise<Tenant> => {
    const org = await createOrg(pg.admin, `${name}-${randomUUID().slice(0, 8)}`, "seller");
    const [user] = await pg.admin
      .insert(users)
      .values({ orgId: org, displayName: `Operator ${name}` })
      .returning();
    const agents = await pg.admin
      .insert(actionAgents)
      .values([
        { orgId: org, name: "a1" },
        { orgId: org, name: "a2" },
      ])
      .returning();
    const [a1, a2] = agents;
    if (user === undefined || a1 === undefined || a2 === undefined) throw new Error("fixture");
    await pg.admin.insert(budgets).values({ orgId: org, currency: "USD", limitMicros: 600_000n });
    await withOrg(pg.app, org, (tx) =>
      insertPolicyVersion(tx, {
        orgId: org,
        document: {
          schema: "levyrail.policy.v1",
          default: "REQUIRE_APPROVAL",
          rules: [{ id: "allow-custom", effect: "ALLOW", when: { action_type: ["custom.*"] } }],
        },
        documentHash: "a".repeat(64),
        createdByUserId: user.id,
      }),
    );
    const key = async (agentId: string) =>
      (
        await createApiKey(pg.admin, org, ["actions:write", "actions:read", "receipts:read"], {
          pepper: PEPPER,
          agentId,
        })
      ).key;
    return {
      org,
      user: user.id,
      agents: [a1.id, a2.id],
      keys: [await key(a1.id), await key(a2.id)],
    };
  };

  beforeAll(async () => {
    pg = await freshPostgres();
    app = createApp({
      db: pg.app,
      apiKey: { pepper: PEPPER },
      logger: { error: () => undefined },
      tokenKeys: loadTokenKeys({
        LEVYRAIL_TOKEN_KEYS: `k1=${Buffer.alloc(32, 1).toString("base64url")}`,
        LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
      }),
    });
    A = await tenant("A");
    B = await tenant("B");
  });
  afterAll(async () => {
    await pg.close();
  });

  const post = (key: string, path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "Idempotency-Key": `"${randomUUID()}"`,
      },
      body: JSON.stringify(body),
    });
  const json = async (r: Response, status: number) => {
    const text = await r.text();
    expect(r.status, text).toBe(status);
    return JSON.parse(text) as Record<string, unknown>;
  };
  /** A delegated action of the agent, started: proposed (ALLOW), then its token. */
  const started = async (key: string) => {
    const p = await json(
      await post(key, "/v1/actions", {
        type: "custom.send_note",
        payload: { text: randomUUID() },
        estimate: { amount_micros: ESTIMATE, currency: "USD" },
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      }),
      201,
    );
    const id = String(p.action_id);
    const tk = await json(await post(key, `/v1/actions/${id}/execution-token`, {}), 201);
    return { id, token: String(tk.execution_token), key };
  };
  const report = (a: { id: string; token: string; key: string }, body: Record<string, unknown>) =>
    post(a.key, `/v1/actions/${a.id}/result`, { execution_token: a.token, ...body });
  const item = (id: string, amount: string) => ({
    provider_id: "acme",
    provider_request_id: id,
    amount_micros: amount,
  });
  const receipt = async (key: string, id: string) => {
    const r = await app.request(`/v1/actions/${id}/receipt`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    return ActionReceiptV1.parse(await json(r, 200));
  };
  const operationOf = async (id: string) => {
    const [op] = await pg.admin
      .select()
      .from(modelOperations)
      .where(eq(modelOperations.actionId, id));
    if (op === undefined) throw new Error("no operation");
    return op.id;
  };
  const estimate = { state: "known", amount_micros: ESTIMATE, basis: "customer_estimate" };
  const na = { state: "not_applicable" };

  it("an unknown outcome keeps its hold, shown as held; only a person's decision settles it", async () => {
    for (const [t, decision] of [
      [A, "charged_at_cap"],
      [B, "not_charged"],
    ] as const) {
      const a = await started(t.keys[0]);
      await json(await report(a, { outcome: "unknown", cost: { state: "unknown" } }), 201);
      const open = await receipt(a.key, a.id);
      expect(open.execution).toMatchObject({ status: "UNKNOWN", report: { outcome: "unknown" } });
      // Held, not spent: never an amount, never 0 (hard rule 7).
      expect(open.cost).toMatchObject({
        lines: [
          {
            kind: "action",
            cost_status: "PENDING",
            amount: { state: "pending", reserved_micros: ESTIMATE },
            estimated: estimate,
            reserved: estimate,
            metered: { state: "pending" },
            reconciled: na,
          },
        ],
        total: { state: "pending", known_micros: "0" },
      });
      const operationId = await operationOf(a.id);
      await withOrg(pg.app, t.org, (tx) =>
        settleUnknown(tx, { operationId, userId: t.user, decision, note: "asked the customer" }),
      );
      const settled = await receipt(a.key, a.id);
      if (decision === "charged_at_cap") {
        const charged = { state: "known", amount_micros: ESTIMATE, basis: "operator_decision" };
        expect(settled.cost).toMatchObject({
          lines: [{ cost_status: "METERED", amount: charged, metered: charged, reserved: na }],
          total: { state: "known", amount_micros: ESTIMATE },
        });
      } else {
        expect(settled.cost).toMatchObject({
          lines: [{ cost_status: "RELEASED", amount: na, estimated: estimate, metered: na }],
          total: { state: "known", amount_micros: "0" },
        });
      }
    }
  });

  it("reported above the estimate: the full amount is metered, the excess is not added twice; a duplicate id counts once; B sees none of it", async () => {
    const first = await started(A.keys[1]);
    await json(
      await report(first, {
        outcome: "succeeded",
        cost: { state: "reported", items: [item("req-1", "300000"), item("req-2", "7")] },
      }),
      201,
    );
    const over = await receipt(first.key, first.id);
    const metered = { state: "known", amount_micros: "300007", basis: "customer_reported" };
    expect(over.cost).toMatchObject({
      currency: "USD",
      lines: [{ cost_status: "METERED", amount: metered, metered, estimated: estimate }],
      total: { state: "known", amount_micros: "300007" },
    });
    // B reports the same provider request id: recorded for B, and B's receipt has B's figure.
    const b = await started(B.keys[1]);
    const rb = await json(
      await report(b, {
        outcome: "succeeded",
        cost: { state: "reported", items: [item("req-1", "11")] },
      }),
      201,
    );
    expect(rb.cost).toMatchObject({ items: [{ status: "recorded" }] });
    const mine = await receipt(b.key, b.id);
    expect(mine.cost.total).toEqual({ state: "known", amount_micros: "11" });
    expect(JSON.stringify(mine)).not.toContain("300007");
    // Neither tenant reads the other's receipt, nor another agent's of its own org.
    for (const [key, id] of [
      [b.key, first.id],
      [first.key, b.id],
      [A.keys[0], first.id],
    ] as const) {
      const r = await app.request(`/v1/actions/${id}/receipt`, {
        headers: { Authorization: `Bearer ${key}` },
      });
      expect(r.status).toBe(404);
    }
  });
});
