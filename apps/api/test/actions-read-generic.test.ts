// docs/lev-012/spec-generic-read.md: `GET /v1/actions/{id}` and its receipt serve a generic
// (delegated) action with the shapes of a CMS one. The actions are made through the routes
// (propose, decision, token, result). Tenants A and B, two agents in A, one budget each.
import { ActionReceiptV1, ActionStatusV1 } from "@levyrail/contracts/api";
import { loadTokenKeys } from "@levyrail/actions-core";
import { budgets, insertPolicyVersion, withOrg } from "@levyrail/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { HOUR, PEPPER, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
let app: ReturnType<typeof createApp>;
beforeEach(async () => {
  t = await setupActions();
  app = createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    logger: { error: () => undefined },
    now: () => T0,
    tokenKeys: loadTokenKeys({
      LEVYRAIL_TOKEN_KEYS: `k1=${Buffer.alloc(32, 1).toString("base64url")}`,
      LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
    }),
  });
  for (const o of [t.A, t.B])
    await t.db.insert(budgets).values({ orgId: o.org, currency: "USD", limitMicros: 1_000_000n });
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const MISSING = "01900000-0000-7000-8000-00000000dead";
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const get = (key: string, path: string) => call(app, "GET", path, key);

/** `custom.*` is allowed without an approval; everything else waits for a human. */
const allowCustom = (o: Org) =>
  withOrg(t.db, o.org, (tx) =>
    insertPolicyVersion(tx, {
      orgId: o.org,
      document: {
        schema: "levyrail.policy.v1",
        default: "REQUIRE_APPROVAL",
        rules: [{ id: "allow-custom", effect: "ALLOW", when: { action_type: ["custom.*"] } }],
      },
      documentHash: "a".repeat(64),
      createdByUserId: o.user,
    }),
  );

const HTTP = {
  type: "http.request",
  payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "Create order" },
};
async function propose(
  o: Org,
  idem: string,
  what: { type: string; payload: unknown } = { type: "custom.send_note", payload: { text: idem } },
  agent = o.agent,
) {
  const key = await t.agentKey(o, agent);
  const r = await call(
    app,
    "POST",
    "/v1/actions",
    key,
    {
      ...what,
      estimate: { amount_micros: "250000", currency: "USD" },
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
    },
    idem,
  );
  const body = await json(r);
  expect(r.status).toBe(201);
  return { id: String(body.action_id), hash: String(body.snapshot_hash), key };
}

const read = async (key: string, id: string) => {
  const status = await get(key, `/v1/actions/${id}`);
  const receipt = await get(key, `/v1/actions/${id}/receipt`);
  expect([status.status, receipt.status]).toEqual([200, 200]);
  return {
    status: ActionStatusV1.parse(await status.json()),
    receipt: ActionReceiptV1.parse(await receipt.json()),
  };
};

describe("reading a generic action", () => {
  it("allowed: status and receipt for its agent and a human of the org; the hold is not zero", async () => {
    for (const o of [t.A, t.B]) {
      await allowCustom(o);
      const a = await propose(o, `p-${o.org}`);
      for (const key of [a.key, await t.humanKey(o)]) {
        const { status, receipt } = await read(key, a.id);
        expect(status).toMatchObject({
          action_id: a.id,
          type: "custom.send_note",
          execution_mode: "delegated",
          workflow_id: null,
          site_id: null,
          post_id: null,
          status: { authorization: "AUTHORIZED", execution: "NOT_STARTED" },
          evidence_level: null,
          snapshot_hash: a.hash,
        });
        expect(receipt).toMatchObject({
          action_id: a.id,
          target: { kind: "generic" },
          snapshot: { hash: a.hash },
        });
        expect(receipt.execution).toMatchObject({ token: null, report: null, attempts: [] });
        // The hold is shown as a hold, never as an amount (hard rule 7).
        const held = { state: "known", amount_micros: "250000", basis: "customer_estimate" };
        expect(receipt.cost).toMatchObject({
          currency: "USD",
          lines: [
            {
              kind: "action",
              cost_status: "RESERVED",
              amount: { state: "pending", reserved_micros: "250000" },
              estimated: held,
              reserved: held,
              metered: { state: "pending" },
              reconciled: { state: "not_applicable" },
            },
          ],
          total: { state: "pending", known_micros: "0" },
        });
      }
    }
  });

  it("after the result: SUCCEEDED, self-reported, not VERIFIED, the reported cost is in the receipt", async () => {
    await allowCustom(t.A);
    const a = await propose(t.A, "p1");
    const tk = await json(
      await call(app, "POST", `/v1/actions/${a.id}/execution-token`, a.key, {}, "tok"),
    );
    const report = (x: typeof a, token: unknown) =>
      call(
        app,
        "POST",
        `/v1/actions/${x.id}/result`,
        x.key,
        {
          execution_token: token,
          outcome: "succeeded",
          external_action_id: "ext-1",
          cost: {
            state: "reported",
            items: [
              { provider_id: "acme", provider_request_id: "req-1", amount_micros: "123456" },
              { provider_id: "acme", provider_request_id: "req-2", amount_micros: "4" },
            ],
          },
        },
        "r1",
      );
    // Started and not yet reported: the token is live and the hold is still a hold.
    const started = await read(a.key, a.id);
    expect(started.status.status.execution).toBe("DISPATCHING");
    expect(started.receipt.execution).toMatchObject({ token: { state: "live" }, report: null });
    expect(started.receipt.cost.lines[0]).toMatchObject({
      cost_status: "PENDING",
      amount: { state: "pending", reserved_micros: "250000" },
    });
    const r = await report(a, tk.execution_token);
    expect(r.status).toBe(201);
    const { status, receipt } = await read(a.key, a.id);
    expect(status.status.execution).toBe("SUCCEEDED");
    expect(status.status.verification).not.toBe("VERIFIED");
    expect(status.evidence_level).toBe("self_reported");
    expect(receipt.evidence_level).toBe("self_reported");
    expect(receipt.execution).toMatchObject({
      token: { state: "redeemed" },
      report: { outcome: "succeeded", late: false, external_action_id: "ext-1" },
    });
    const metered = { state: "known", amount_micros: "123460", basis: "customer_reported" };
    expect(receipt.cost).toMatchObject({
      lines: [
        {
          kind: "action",
          cost_status: "METERED",
          amount: metered,
          metered,
          estimated: { amount_micros: "250000", basis: "customer_estimate" },
          reserved: { state: "not_applicable" },
          reconciled: { state: "not_applicable" },
        },
      ],
      total: { state: "known", amount_micros: "123460" },
    });
    // B sees nothing of it, and B's own receipt has none of A's figures.
    await allowCustom(t.B);
    const b = await propose(t.B, "p1");
    expect(JSON.stringify((await read(b.key, b.id)).receipt)).not.toContain("123460");
  });

  it("waiting for approval: PENDING and no approval; then the approval bound to the hash", async () => {
    const a = await propose(t.A, "p1", HTTP);
    const human = await t.humanKey(t.A);
    const before = await read(human, a.id);
    expect(before.status.status.authorization).toBe("PENDING");
    expect(before.receipt.authorization.approval).toBeNull();
    const d = await call(app, "POST", `/v1/approvals/${a.id}/decision`, human, {
      decision: "approve",
      snapshot_hash: a.hash,
    });
    expect(d.status).toBe(201);
    const after = await read(a.key, a.id);
    expect(after.status.status.authorization).toBe("AUTHORIZED");
    expect(after.receipt.authorization.approval).toMatchObject({
      decision: "approve",
      snapshot_hash: a.hash,
    });
    // Cancelled before it started: the hold is released and nothing was spent.
    const c = await propose(t.A, "p2", HTTP);
    const cancel = await call(app, "POST", `/v1/actions/${c.id}/cancel`, c.key, {}, "c1");
    expect(cancel.status).toBe(200);
    const gone = await read(c.key, c.id);
    expect(gone.receipt.cost).toMatchObject({
      lines: [{ kind: "action", cost_status: "RELEASED", amount: { state: "not_applicable" } }],
      total: { state: "known", amount_micros: "0" },
    });
  });

  it("not yours: the 404 of a missing id for B and for A's other agent; no scope is 403", async () => {
    await allowCustom(t.A);
    const a = await propose(t.A, "p1");
    const strangers = [
      await t.agentKey(t.B),
      await t.humanKey(t.B),
      await t.agentKey(t.A, t.A.agent2),
    ];
    for (const path of ["/v1/actions/{id}", "/v1/actions/{id}/receipt"])
      for (const key of strangers) {
        const foreign = await get(key, path.replace("{id}", a.id));
        const absent = await get(key, path.replace("{id}", MISSING));
        expect([foreign.status, absent.status], path).toEqual([404, 404]);
        expect(await foreign.text(), path).toBe(await absent.text());
      }
    const noScope = await t.key(t.A.org, ["actions:write"], { agentId: t.A.agent });
    expect((await get(noScope, `/v1/actions/${a.id}`)).status).toBe(403);
    expect((await get(noScope, `/v1/actions/${a.id}/receipt`)).status).toBe(403);
  });

  it("denied by the policy: nothing was held, and the receipt says so", async () => {
    for (const o of [t.A, t.B]) {
      await withOrg(t.db, o.org, (tx) =>
        insertPolicyVersion(tx, {
          orgId: o.org,
          document: {
            schema: "levyrail.policy.v1",
            default: "REQUIRE_APPROVAL",
            rules: [{ id: "deny-custom", effect: "DENY", when: { action_type: ["custom.*"] } }],
          },
          documentHash: "b".repeat(64),
          createdByUserId: o.user,
        }),
      );
      const key = await t.agentKey(o);
      const r = await call(
        app,
        "POST",
        "/v1/actions",
        key,
        {
          type: "custom.send_note",
          payload: { text: "x" },
          estimate: { amount_micros: "250000", currency: "USD" },
          expires_at: new Date(T0.getTime() + HOUR).toISOString(),
        },
        "denied",
      );
      const id = String((await json(r)).action_id);
      const { status, receipt } = await read(key, id);
      expect(status.status.authorization).toBe("DENIED");
      expect(receipt.cost).toEqual({
        currency: "USD",
        lines: [
          {
            kind: "action",
            operation_id: null,
            cost_status: "NOT_APPLICABLE",
            amount: { state: "not_applicable", note: "denied_nothing_held" },
          },
        ],
        total: { state: "known", amount_micros: "0" },
      });
    }
  });
});
