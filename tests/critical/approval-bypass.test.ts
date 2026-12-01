// FAILURE 4: the approval step bypassed. Real Postgres, two tenants, two sites.
import { actions, approvals, claimJobs, jobs } from "@levyrail/db";
import { describe, expect, it } from "vitest";
import { runDispatch } from "../../apps/worker/src/index.js";
import { type ActionSnapshotInput, actionSnapshot } from "../../packages/actions-core/src/index.js";
import { json, useApiFixture } from "./api-fixture.js";
import { describePg } from "../adversarial/fixture.js";
import { useWorkerFixture } from "../adversarial/worker-fixture.js";

describePg("approval bypass — API", () => {
  const get = useApiFixture();

  it("an approval carrying another action's snapshot hash is refused in both directions", async () => {
    const f = get();
    const a = await f.prepare("A");
    const b = await f.prepare("B");
    for (const r of [
      await f.decide(f.keys.humanA, a.action_id, b.snapshot_hash),
      await f.decide(f.keys.humanB, b.action_id, a.snapshot_hash),
    ]) {
      expect(r.status).toBe(409);
      expect(await json(r)).toMatchObject({ code: "snapshot_mismatch" });
    }
    expect(await f.pg.admin.select().from(approvals)).toEqual([]);
    expect(await f.pg.admin.select().from(jobs)).toEqual([]);
  });

  it("only a human key of the action's own client can approve: agent keys never can", async () => {
    const f = get();
    const a = await f.prepare("A");
    // An agent key can never carry the decide scope (database constraint), ...
    await expect(
      f.key(f.A.org, ["approvals:decide", "actions:write"], { agentId: f.A.agent }),
    ).rejects.toThrow(/Failed query/);
    // ... and the keys that do exist are refused.
    const refused = [
      await f.decide(f.keys.agentA, a.action_id, a.snapshot_hash),
      await f.decide(f.keys.secondAgentA, a.action_id, a.snapshot_hash),
      await f.decide(f.keys.humanB, a.action_id, a.snapshot_hash),
      await f.decide(f.keys.parent, a.action_id, a.snapshot_hash),
    ];
    for (const r of refused) expect([403, 404]).toContain(r.status);
    expect(await f.pg.admin.select().from(approvals)).toEqual([]);
    expect(await f.pg.admin.select().from(jobs)).toEqual([]);
    const rows = await f.pg.admin.select().from(actions);
    expect(rows.map((row) => row.authorizationStatus)).toEqual(["PENDING"]);
  });

  it("no job exists for a pending, rejected or cancelled action, so a worker has nothing to run", async () => {
    const f = get();
    const pending = await f.prepare("A");
    const rejected = await f.prepare("B");
    const reject = await f.post(`/v1/approvals/${rejected.action_id}/decision`, f.keys.humanB, {
      decision: "reject",
      snapshot_hash: rejected.snapshot_hash,
    });
    expect(reject.status).toBe(201);
    expect(await f.pg.admin.select().from(jobs)).toEqual([]);
    expect(await claimJobs(f.pg.app, new Date("2030-01-01T00:00:00Z"), 60, 10)).toEqual([]);
    expect((await f.cancel(f.keys.agentA, pending.action_id)).status).toBe(200);
    // Approving after the cancel or after the rejection changes nothing.
    for (const r of [
      await f.decide(f.keys.humanA, pending.action_id, pending.snapshot_hash),
      await f.decide(f.keys.humanB, rejected.action_id, rejected.snapshot_hash),
    ])
      expect(r.status).toBe(409);
    expect(await f.pg.admin.select().from(jobs)).toEqual([]);
  });
});

describePg("approval bypass — content changed after approval", () => {
  const get = useWorkerFixture();

  it.each(["content", "title", "version"] as const)(
    "a draft whose %s changed after approval is never written; the other site still publishes",
    async (field) => {
      const f = get();
      const a = await f.prepared("A");
      const b = await f.prepared("B");
      const edited = {
        ...f.deps,
        reader: {
          readPost: async (...args: Parameters<typeof f.deps.reader.readPost>) => {
            const post = await f.deps.reader.readPost(...args);
            return { ...post, [field]: `${post[field]} edited after approval` };
          },
        },
      };
      const claimed = await claimJobs(f.deps.db, f.deps.now(), 60, 10);
      const job = (id: string) => {
        const found = claimed.find((j) => j.actionId === id);
        if (!found) throw new Error("claim missing");
        return found;
      };
      expect(await runDispatch(edited, job(a))).not.toBe("published");
      expect(await runDispatch(f.deps, job(b))).toBe("published");
      expect(f.writes()).toEqual([0, 1]);
      const rows = await f.rows("A", a);
      expect(rows.attempts).toEqual([]);
      expect(rows.status).not.toBe("SUCCEEDED");
      expect((await f.rows("B", b)).status).toBe("SUCCEEDED");
    },
  );
});

describe("approval bypass — delegated mode and policy (LEV-012, ADR-006 to ADR-008)", () => {
  it.todo("ADR-006 §5.6 an approval of hash H does not authorise a generic snapshot with hash H′");
  it("ADR-006 §5.5 a changed value, target, estimate, verification check or expires_at gives another hash", () => {
    // What the approver approves is this hash (rule 4). Each part they see must move it; the
    // same content written another way (Unicode form, key order) must not.
    const base = {
      action_type: "http.request",
      execution_mode: "delegated" as const,
      org_id: "0190f5d2-0000-7000-8000-00000000000a",
      agent_id: "0190f5d2-0000-7000-8000-0000000000a1",
      payload_schema: "levyrail.http_request.v1",
      payload: { method: "POST", body: { note: "Café" }, verification: { expect_status: 201 } },
      target: { host: "api.example.com", url: "https://api.example.com/v1/orders" },
      estimate: {
        state: "known" as const,
        amount_micros: "250000",
        currency: "USD",
        basis: "customer_estimate" as const,
      },
      expires_at: "2027-03-04T10:00:00.000Z",
    };
    const hash = (over: Partial<ActionSnapshotInput>) => actionSnapshot({ ...base, ...over }).hash;
    const changed = {
      value: hash({ payload: { ...base.payload, body: { note: "Cafe" } } }),
      target: hash({
        target: { host: "api.example.com", url: "https://api.example.com/v1/refunds" },
      }),
      targetHost: hash({ target: { host: "evil.example.com", url: base.target.url } }),
      estimate: hash({ estimate: { ...base.estimate, amount_micros: "250001" } }),
      currency: hash({ estimate: { ...base.estimate, currency: "EUR" } }),
      verification: hash({ payload: { ...base.payload, verification: { expect_status: 200 } } }),
      expiresAt: hash({ expires_at: "2027-03-04T10:00:01.000Z" }),
      otherTenant: hash({ org_id: "0190f5d2-0000-7000-8000-00000000000b" }),
      otherAgent: hash({ agent_id: "0190f5d2-0000-7000-8000-0000000000b1" }),
      mode: hash({ execution_mode: "managed" }),
    };
    const original = hash({});
    expect(new Set([original, ...Object.values(changed)]).size).toBe(
      1 + Object.keys(changed).length,
    );
    const sameInNfdAndOtherOrder = JSON.parse(
      '{"verification":{"expect_status":201},"body":{"note":"Cafe\\u0301"},"method":"POST"}',
    ) as unknown;
    expect(hash({ payload: sameInNfdAndOtherOrder })).toBe(original);
  });
  it.todo(
    "ADR-007 §2.3 no token for an action that is PENDING, REJECTED, CANCELLED, EXPIRED or DENIED",
  );
  it.todo(
    "ADR-007 §5.2 a token of another action or another snapshot is refused with the generic 404",
  );
  it.todo("ADR-008 §5.1 no policy → REQUIRE_APPROVAL: a token needs a recorded approval");
  it.todo(
    "ADR-008 §5.2 an AUTHORIZED event with source policy is refused unless the stored decision is ALLOW",
  );
  it.todo("ADR-008 §5.3 DENY is final: approving a denied action is refused and no hold exists");
  it.todo(
    "ADR-008 §5.5 publishing a new policy version never changes the decision of an existing action",
  );
  it.todo("ADR-007 §2.1 a customer key proposing managed mode is refused");
});
