// FAILURE 4: the approval step bypassed. Real Postgres, two tenants, two sites.
import {
  actionEvents,
  actions,
  approvals,
  claimJobs,
  executionReports,
  executionTokens,
  insertPolicyVersion,
  jobs,
  modelOperations,
  transition,
  withOrg,
} from "@levyrail/db";
import { describe, expect, it } from "vitest";
import { runDispatch } from "../../apps/worker/src/index.js";
import {
  type ActionSnapshotInput,
  actionSnapshot,
  mintExecutionToken,
  parseExecutionToken,
} from "../../packages/actions-core/src/index.js";
import { json, missingId, tokenKeys, useApiFixture } from "./api-fixture.js";
import {
  type F,
  type Proposal,
  delegatedWorld,
  postDelegated,
  report,
  requestToken,
  succeeded,
  wait,
  withToken,
} from "./delegated.js";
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

describePg("approval bypass — a DENY of the policy (ADR-008 §5.3, managed mode)", () => {
  const get = useApiFixture();
  const policy = (rules: unknown[]) => ({
    document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules },
  });
  const v = (r: { policy: unknown }) => {
    const p = r.policy as { version: unknown; decision: unknown };
    return { version: p.version, decision: p.decision };
  };
  const DENY_CMS_PUBLISH = {
    id: "deny-cms",
    effect: "DENY",
    when: { action_type: ["cms.publish_post"] },
  };

  it("DENY is final: no approval, rejection, cancel or later policy version reopens it, nothing is queued; B is untouched", async () => {
    const f = get();
    const publisher = await f.key(f.A.org, ["policies:write"], { userId: f.A.user });
    // An A action proposed before the policy: the positive control for humanA (DENY is per action).
    const w = await f.open(f.keys.agentA, f.A.site, "workflow-before");
    expect(w.status).toBe(201);
    const { workflow_id } = (await json(w)) as { workflow_id: string };
    const before = await f.post("/v1/actions", f.keys.agentA, f.proposalBody(workflow_id), "p0");
    expect(before.status).toBe(201);
    const earlier = (await json(before)) as { action_id: string; snapshot_hash: string };

    const v1 = await f.post("/v1/policy/versions", publisher, policy([DENY_CMS_PUBLISH]));
    expect(v1.status).toBe(201);
    const a = await f.prepare("A"); // a DENY is a created action (201), closed at once
    expect(a).toMatchObject({ policy: { decision: "DENY" } });
    const b = await f.prepare("B"); // B has no policy: REQUIRE_APPROVAL
    expect(b).toMatchObject({ policy: { decision: "REQUIRE_APPROVAL" } });

    const refusedAsNotPending = async () => {
      for (const decision of ["approve", "reject"]) {
        const r = await f.post(`/v1/approvals/${a.action_id}/decision`, f.keys.humanA, {
          decision,
          snapshot_hash: a.snapshot_hash,
        });
        expect(r.status, decision).toBe(409);
        expect(await json(r), decision).toMatchObject({ code: "not_pending" });
      }
    };
    await refusedAsNotPending();
    const cancel = await f.cancel(f.keys.agentA, a.action_id);
    expect(cancel.status).toBe(409);
    expect(await json(cancel)).toMatchObject({ code: "too_late" });
    // A later version without the rule does not reopen it.
    const v2 = await f.post("/v1/policy/versions", publisher, policy([]));
    expect(v2.status).toBe(201);
    await refusedAsNotPending();

    // Controls: humanA approves A's earlier pending action, humanB approves B's.
    expect((await f.decide(f.keys.humanA, earlier.action_id, earlier.snapshot_hash)).status).toBe(
      201,
    );
    expect((await f.decide(f.keys.humanB, b.action_id, b.snapshot_hash)).status).toBe(201);
    const claimed = await claimJobs(f.pg.app, new Date("2030-01-01T00:00:00Z"), 60, 10);
    expect(claimed.map((j) => [j.orgId, j.actionId]).sort()).toEqual(
      [
        [f.A.org, earlier.action_id],
        [f.B.org, b.action_id],
      ].sort(),
    );

    // End state: the denied action is as it was, for the reason of its rule; no approval of it.
    const [denied] = (await f.pg.admin.select().from(actions)).filter((x) => x.id === a.action_id);
    expect(denied).toMatchObject({
      authorizationStatus: "DENIED",
      executionStatus: "NOT_STARTED",
      policyDecision: "DENY",
      policyMatchedRules: ["deny-cms"],
    });
    const decided = (await f.pg.admin.select().from(approvals)).map((x) => x.actionId).sort();
    expect(decided).toEqual([earlier.action_id, b.action_id].sort());
  });

  it("after a DENY, a second proposal of the same content is a new action decided anew under the active version", async () => {
    const f = get();
    const publisher = await f.key(f.A.org, ["policies:write"], { userId: f.A.user });
    const w = await f.open(f.keys.agentA, f.A.site, "same-content");
    expect(w.status).toBe(201);
    const { workflow_id } = (await json(w)) as { workflow_id: string };
    type Proposed = { action_id: string; snapshot_hash: string; policy: unknown };
    const propose = async (idem: string) => {
      const r = await f.post("/v1/actions", f.keys.agentA, f.proposalBody(workflow_id), idem);
      expect(r.status, idem).toBe(201);
      return (await json(r)) as Proposed;
    };

    expect(
      (await f.post("/v1/policy/versions", publisher, policy([DENY_CMS_PUBLISH]))).status,
    ).toBe(201);
    const first = await propose("first");
    const second = await propose("second"); // same content, same version: denied again, by its own decision
    expect(v(first)).toEqual({ version: 1, decision: "DENY" });
    expect(v(second)).toEqual({ version: 1, decision: "DENY" });
    expect(second.action_id).not.toBe(first.action_id);

    expect((await f.post("/v1/policy/versions", publisher, policy([]))).status).toBe(201);
    const third = await propose("third"); // same content under v2: not bound by the earlier DENY
    expect(v(third)).toEqual({ version: 2, decision: "REQUIRE_APPROVAL" });
    expect(third.snapshot_hash).toBe(first.snapshot_hash);
    expect((await f.decide(f.keys.humanA, third.action_id, third.snapshot_hash)).status).toBe(201);
    const claimed = await claimJobs(f.pg.app, new Date("2030-01-01T00:00:00Z"), 60, 10);
    expect(claimed.map((j) => j.actionId)).toEqual([third.action_id]);

    const rows = (await f.pg.admin.select().from(actions)).filter(
      (x) => x.workflowId === workflow_id,
    );
    expect(
      rows
        .map((x) => [x.id, x.policyVersion, x.policyDecision, x.authorizationStatus])
        .sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    ).toEqual(
      [
        [first.action_id, 1, "DENY", "DENIED"],
        [second.action_id, 1, "DENY", "DENIED"],
        [third.action_id, 2, "REQUIRE_APPROVAL", "AUTHORIZED"],
      ].sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    );
  });

  it("a new version never re-decides an existing action: a v1 action waiting for approval stays approvable after a v2 DENY (ADR-008 §2.4)", async () => {
    const f = get();
    const publisher = await f.key(f.A.org, ["policies:write"], { userId: f.A.user });
    expect((await f.post("/v1/policy/versions", publisher, policy([]))).status).toBe(201);
    const waiting = await f.prepare("A");
    expect(v(waiting)).toEqual({ version: 1, decision: "REQUIRE_APPROVAL" });

    expect(
      (await f.post("/v1/policy/versions", publisher, policy([DENY_CMS_PUBLISH]))).status,
    ).toBe(201);
    const w = await f.open(f.keys.agentA, f.A.site, "after-v2");
    const { workflow_id } = (await json(w)) as { workflow_id: string };
    const later = await f.post("/v1/actions", f.keys.agentA, f.proposalBody(workflow_id), "later");
    expect(later.status).toBe(201);
    expect(v((await json(later)) as { policy: unknown })).toEqual({ version: 2, decision: "DENY" });

    expect((await f.decide(f.keys.humanA, waiting.action_id, waiting.snapshot_hash)).status).toBe(
      201,
    );
    const claimed = await claimJobs(f.pg.app, new Date("2030-01-01T00:00:00Z"), 60, 10);
    expect(claimed.map((j) => j.actionId)).toEqual([waiting.action_id]);
    const [row] = (await f.pg.admin.select().from(actions)).filter(
      (x) => x.id === waiting.action_id,
    );
    expect(row).toMatchObject({ policyVersion: 1, policyDecision: "REQUIRE_APPROVAL" });
  });
});

describe("approval bypass — the snapshot hash (ADR-006 §5.5)", () => {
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
});

describePg("approval bypass — delegated mode and policy (LEV-012, ADR-006 to ADR-008)", () => {
  const get = useApiFixture();
  const code = async (r: Response) => ((await json(r)) as { code?: string }).code;
  const rowOf = async (f: F, id: string) =>
    (await f.pg.admin.select().from(actions)).find((x) => x.id === id);
  const tokensOf = async (f: F, id: string) =>
    (await f.pg.admin.select().from(executionTokens)).filter((t) => t.actionId === id);
  const proposed = async (f: F, side: "A" | "B", idem: string, p: Proposal = {}) => {
    const r = await postDelegated(f, side, idem, p);
    expect(r.status).toBe(201);
    return (await json(r)) as { action_id: string; snapshot_hash: string };
  };
  const decide = (f: F, side: "A" | "B", id: string, decision: string, hash: string) =>
    Promise.resolve(
      f.post(`/v1/approvals/${id}/decision`, side === "A" ? f.keys.humanA : f.keys.humanB, {
        decision,
        snapshot_hash: hash,
      }),
    );
  /** No token, nothing written for it, the action not started. */
  const noToken = async (f: F, side: "A" | "B", id: string, idem = "t1") => {
    const r = await requestToken(f, side, id, idem);
    expect(r.status, id).not.toBe(201);
    expect(r.status, id).not.toBe(200);
    expect(await tokensOf(f, id)).toEqual([]);
    expect((await rowOf(f, id))?.executionStatus).toBe("NOT_STARTED");
    return r;
  };

  it("ADR-006 §5.6 an approval of hash H does not authorise a generic snapshot with hash H′", async () => {
    const f = get();
    await delegatedWorld(f);
    const a = await proposed(f, "A", "p1", { type: "custom.review_post" });
    const other = await proposed(f, "A", "p2", { type: "custom.review_post" });
    const b = await proposed(f, "B", "p1", { type: "custom.review_post" });
    expect(a.snapshot_hash).not.toBe(other.snapshot_hash);
    // The hash of another action of the same org, of another tenant's action, and a made-up one.
    for (const wrong of [other.snapshot_hash, b.snapshot_hash, "f".repeat(64)]) {
      const r = await decide(f, "A", a.action_id, "approve", wrong);
      expect(r.status).toBe(409);
      expect(await code(r)).toBe("snapshot_mismatch");
    }
    expect(
      (await f.pg.admin.select().from(approvals)).filter((x) => x.actionId === a.action_id),
    ).toEqual([]);
    expect((await rowOf(f, a.action_id))?.authorizationStatus).toBe("PENDING");
    expect(await code(await noToken(f, "A", a.action_id))).toBe("action_not_executable");
    // The right hash authorises exactly that action, and only then a token exists.
    expect((await decide(f, "A", a.action_id, "approve", a.snapshot_hash)).status).toBe(201);
    expect((await requestToken(f, "A", a.action_id, "t2")).status).toBe(201);
    expect((await rowOf(f, other.action_id))?.authorizationStatus).toBe("PENDING");
    expect((await rowOf(f, b.action_id))?.authorizationStatus).toBe("PENDING");
  });

  it("ADR-007 §2.3 no token for an action that is PENDING, REJECTED, CANCELLED, EXPIRED or DENIED", async () => {
    const f = get();
    await delegatedWorld(f);
    const pending = await proposed(f, "A", "pending", { type: "custom.review_post" });
    const rejected = await proposed(f, "A", "rejected", { type: "custom.review_post" });
    expect(
      (await decide(f, "A", rejected.action_id, "reject", rejected.snapshot_hash)).status,
    ).toBe(201);
    const cancelled = await proposed(f, "A", "cancelled");
    expect((await f.cancel(f.keys.agentA, cancelled.action_id)).status).toBe(200);
    const expiring = await proposed(f, "A", "expired", { expiresInMs: 3_000 });
    const denied = await proposed(f, "A", "denied", { type: "custom.forbidden_wire" });
    const fine = await proposed(f, "B", "fine");
    await wait(4_000);
    const expected = {
      PENDING: pending.action_id,
      REJECTED: rejected.action_id,
      CANCELLED: cancelled.action_id,
      DENIED: denied.action_id,
    };
    for (const [state, id] of Object.entries(expected))
      expect((await rowOf(f, id))?.authorizationStatus, state).toBe(state);
    // EXPIRED: before the expire job runs the row is still AUTHORIZED with expires_at past; the
    // database refuses on its own clock (§2.3 item 2), the same check that ends in EXPIRED.
    expect((await rowOf(f, expiring.action_id))?.authorizationStatus).toBe("AUTHORIZED");
    for (const [id, why] of [
      [pending.action_id, /PENDING/],
      [rejected.action_id, /REJECTED/],
      [cancelled.action_id, /CANCELLED/],
      [expiring.action_id, /expired/],
    ] as const) {
      const r = await noToken(f, "A", id);
      expect(r.status, id).toBe(409);
      const p = (await json(r)) as { code?: string; detail?: string };
      expect(p.code, id).toBe("action_not_executable");
      expect(p.detail, id).toMatch(why);
    }
    // DENIED has no hold: the route names the state all the same (issue #772, fixed in #1218).
    const d = await noToken(f, "A", denied.action_id);
    expect(d.status).toBe(409);
    expect(await json(d)).toMatchObject({ code: "action_not_executable", detail: "DENIED" });
    // B's live action is not affected.
    expect((await requestToken(f, "B", fine.action_id, "t1")).status).toBe(201);
  });

  it("ADR-007 §5.2 a token of another action or another snapshot is refused with the generic 404", async () => {
    const f = get();
    await delegatedWorld(f);
    const a = await withToken(f, "A", "p1");
    const other = await withToken(f, "A", "p2");
    const b = await withToken(f, "B", "p1");
    const [row] = await tokensOf(f, a.id);
    const action = await rowOf(f, a.id);
    if (row === undefined || action === undefined) throw new Error("token row missing");
    const parsed = parseExecutionToken(a.token);
    if (parsed === null) throw new Error("token does not parse");
    // Signed with the right key, for the right action, but over another snapshot hash.
    const forged = mintExecutionToken(tokenKeys, {
      tokenId: parsed.tokenId,
      actionId: a.id,
      orgId: f.A.org,
      snapshotHash: "e".repeat(64),
      reservationId: row.reservationId,
      expiresAtSeconds: parsed.expiresAtSeconds,
    }).token;
    // The control: the same inputs with the stored hash give back the real token byte for byte,
    // so the forgery differs in the snapshot hash only.
    expect(
      mintExecutionToken(tokenKeys, {
        tokenId: parsed.tokenId,
        actionId: a.id,
        orgId: f.A.org,
        snapshotHash: action.snapshotHash,
        reservationId: row.reservationId,
        expiresAtSeconds: parsed.expiresAtSeconds,
      }).token,
    ).toBe(a.token);
    const missing = await report(f, "A", missingId, succeeded(a.token), "r1");
    expect(missing.status).toBe(404);
    const generic404 = await missing.text();
    for (const [name, token] of [
      ["another action's token", other.token],
      ["another tenant's token", b.token],
      ["another snapshot", forged],
    ] as const) {
      const r = await report(f, "A", a.id, succeeded(token), `r-${name}`);
      expect(r.status, name).toBe(404);
      expect(await r.text(), name).toBe(generic404);
    }
    expect(await f.pg.admin.select().from(executionReports)).toEqual([]);
    expect((await rowOf(f, a.id))?.executionStatus).toBe("DISPATCHING");
    // The right token still works, once.
    expect((await report(f, "A", a.id, succeeded(a.token), "r-ok")).status).toBe(201);
  });

  it("ADR-008 §5.1 no policy → REQUIRE_APPROVAL: a token needs a recorded approval", async () => {
    const f = get();
    await delegatedWorld(f, ["A", "B"], 10_000_000n, false);
    const a = await proposed(f, "A", "p1");
    const b = await proposed(f, "B", "p1");
    expect(await rowOf(f, a.action_id)).toMatchObject({
      authorizationStatus: "PENDING",
      policyDecision: "REQUIRE_APPROVAL",
      policyVersion: null,
    });
    expect(await code(await noToken(f, "A", a.action_id))).toBe("action_not_executable");
    // B's person cannot approve A's action.
    expect((await decide(f, "B", a.action_id, "approve", a.snapshot_hash)).status).toBe(404);
    expect((await rowOf(f, a.action_id))?.authorizationStatus).toBe("PENDING");
    expect((await decide(f, "A", a.action_id, "approve", a.snapshot_hash)).status).toBe(201);
    expect((await requestToken(f, "A", a.action_id, "t2")).status).toBe(201);
    expect((await rowOf(f, b.action_id))?.authorizationStatus).toBe("PENDING");
  });

  it("ADR-008 §5.2 an AUTHORIZED event with source policy is refused unless the stored decision is ALLOW", async () => {
    const f = get();
    await delegatedWorld(f);
    const review = await proposed(f, "A", "review", { type: "custom.review_post" });
    const denied = await proposed(f, "A", "denied", { type: "custom.forbidden_wire" });
    const allowed = await proposed(f, "A", "allowed");
    const theirs = await proposed(f, "B", "review", { type: "custom.review_post" });
    /** The whole message chain of the refusal: the reason must be the rule under test. */
    const refusal = async (org: string, id: string, from: string) => {
      try {
        await withOrg(f.pg.app, org, (tx) =>
          transition(
            tx,
            org,
            id,
            "authorization",
            from,
            "AUTHORIZED",
            { kind: "system" },
            "policy",
            new Date(),
          ),
        );
      } catch (e) {
        let text = "";
        for (let x: unknown = e; x instanceof Error; x = x.cause) text += ` ${x.message}`;
        return text;
      }
      throw new Error("the AUTHORIZED event was accepted");
    };
    // The policy rule itself: the stored decision is REQUIRE_APPROVAL, not ALLOW.
    expect(await refusal(f.A.org, review.action_id, "PENDING")).toMatch(
      /source policy\) without its evidence: policy decision REQUIRE_APPROVAL/,
    );
    expect((await rowOf(f, review.action_id))?.authorizationStatus).toBe("PENDING");
    // A DENIED action is closed before any rule runs: this proves DENY is final, not the rule.
    expect(await refusal(f.A.org, denied.action_id, "DENIED")).toMatch(/closed/);
    expect((await rowOf(f, denied.action_id))?.authorizationStatus).toBe("DENIED");
    // From A's session, an event on B's action is refused by the same-tenant check (rule 2).
    expect(await refusal(f.A.org, theirs.action_id, "PENDING")).toMatch(
      /cross-tenant reference: action_id belongs to another organization/,
    );
    expect((await rowOf(f, theirs.action_id))?.authorizationStatus).toBe("PENDING");
    expect(await tokensOf(f, review.action_id)).toEqual([]);
    // The control: an ALLOW decision is authorised by exactly one policy event and no approval.
    const events = (await f.pg.admin.select().from(actionEvents)).filter(
      (e) => e.actionId === allowed.action_id && e.axis === "authorization",
    );
    expect(events.map((e) => [e.toStatus, e.source])).toEqual([["AUTHORIZED", "policy"]]);
    expect(
      (await f.pg.admin.select().from(approvals)).filter((x) => x.actionId === allowed.action_id),
    ).toEqual([]);
  });

  it("ADR-008 §5.3 DENY is final (delegated mode): a denied action gets no budget hold and no token", async () => {
    const f = get();
    await delegatedWorld(f);
    const d = await proposed(f, "A", "denied", { type: "custom.forbidden_wire" });
    const b = await proposed(f, "B", "denied", { type: "custom.forbidden_wire" });
    expect(await rowOf(f, d.action_id)).toMatchObject({
      authorizationStatus: "DENIED",
      policyDecision: "DENY",
    });
    // No person can turn it around, and no route gives it a token.
    expect((await decide(f, "A", d.action_id, "approve", d.snapshot_hash)).status).toBe(409);
    await noToken(f, "A", d.action_id);
    expect((await rowOf(f, d.action_id))?.authorizationStatus).toBe("DENIED");
    for (const x of [d, b]) {
      expect(
        (await f.pg.admin.select().from(modelOperations)).filter((o) => o.actionId === x.action_id),
      ).toEqual([]);
      expect(
        (await f.pg.admin.select().from(approvals)).filter((o) => o.actionId === x.action_id),
      ).toEqual([]);
    }
    // The same request again is the stored DENIED, never a second decision.
    const again = await postDelegated(f, "A", "denied", { type: "custom.forbidden_wire" });
    expect(again.status).toBe(200);
    expect(((await json(again)) as { action_id: string }).action_id).toBe(d.action_id);
  });

  it("ADR-008 §5.5 publishing a new policy version never changes the decision of an existing action", async () => {
    const f = get();
    await delegatedWorld(f);
    const pending = await proposed(f, "A", "pending", { type: "custom.review_post" });
    const allowed = await proposed(f, "A", "allowed");
    const bAllowed = await proposed(f, "B", "allowed");
    // Version 2 of A flips both: review_post now allowed, send_note now denied.
    await withOrg(f.pg.app, f.A.org, (tx) =>
      insertPolicyVersion(tx, {
        orgId: f.A.org,
        document: {
          schema: "levyrail.policy.v1",
          default: "REQUIRE_APPROVAL",
          rules: [
            { id: "allow-review", effect: "ALLOW", when: { action_type: ["custom.review_post"] } },
            { id: "deny-note", effect: "DENY", when: { action_type: ["custom.send_note"] } },
          ],
        },
        documentHash: "d".repeat(64),
        createdByUserId: f.A.user,
      }),
    );
    expect(await rowOf(f, pending.action_id)).toMatchObject({
      authorizationStatus: "PENDING",
      policyVersion: 1,
      policyDecision: "REQUIRE_APPROVAL",
    });
    expect(await code(await noToken(f, "A", pending.action_id))).toBe("action_not_executable");
    expect(await rowOf(f, allowed.action_id)).toMatchObject({
      authorizationStatus: "AUTHORIZED",
      policyVersion: 1,
      policyDecision: "ALLOW",
    });
    expect((await requestToken(f, "A", allowed.action_id, "t1")).status).toBe(201);
    // New proposals are decided by version 2; B's policy is B's own.
    const fresh = await proposed(f, "A", "fresh", { type: "custom.review_post" });
    expect(await rowOf(f, fresh.action_id)).toMatchObject({
      authorizationStatus: "AUTHORIZED",
      policyVersion: 2,
    });
    expect((await rowOf(f, bAllowed.action_id))?.policyVersion).toBe(1);
    const bNote = await proposed(f, "B", "note-after");
    expect((await rowOf(f, bNote.action_id))?.authorizationStatus).toBe("AUTHORIZED");
  });

  it("ADR-007 §2.1 a customer key proposing managed mode is refused", async () => {
    const f = get();
    await delegatedWorld(f);
    for (const side of ["A", "B"] as const) {
      const r = await f.post(
        "/v1/actions",
        side === "A" ? f.keys.agentA : f.keys.agentB,
        {
          type: "custom.send_note",
          payload: { text: "managed please" },
          estimate: { amount_micros: "250000", currency: "USD" },
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          execution_mode: "managed",
        },
        "managed",
      );
      expect(r.status).toBe(403);
      expect(await code(r)).toBe("execution_mode_not_allowed");
    }
    expect(await f.pg.admin.select().from(actions)).toEqual([]);
    expect(await f.pg.admin.select().from(modelOperations)).toEqual([]);
  });
});
