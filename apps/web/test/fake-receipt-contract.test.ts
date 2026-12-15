import { describe, expect, it } from "vitest";
import { createFakeApi, type FakeOrg } from "../src/fake-api.js";
import { ACTION_A1, ACTION_A2, ACTION_B1, HASH_A, HASH_B, ORG_A, ORG_B } from "./fixtures.js";
import { SITE_A, SITE_B, action, twoOrgs } from "./fixtures.js";

/**
 * The fake's receipt follows the rules of the receipt contract it stands in for
 * (packages/contracts/src/api/receipt.ts), so a screen shown with it shows what a real receipt can
 * be (#1290 nit). apps/web does not depend on the contracts package, so the two rules are written
 * out here: `receipt_id` is `rcpt_` and the action id, and the policy is the one that let the
 * action reach its state (no policy and a person, or a rule's ALLOW or DENY). Two workspaces.
 */
const A3 = "00000000-0000-4000-8000-000000000a03";
const B2 = "00000000-0000-4000-8000-000000000b02";

function orgs(): FakeOrg[] {
  const [a, b] = twoOrgs() as [FakeOrg, FakeOrg];
  return [
    {
      ...a,
      actions: [
        action(ACTION_A1, SITE_A, HASH_A), // PENDING: left to a person
        action(ACTION_A2, SITE_A, HASH_A, "AUTHORIZED"), // no approval: a policy ALLOW
        action(A3, SITE_A, HASH_A, "DENIED"), // no approval: a policy DENY
      ],
    },
    {
      ...b,
      actions: [action(ACTION_B1, SITE_B, HASH_B, "AUTHORIZED"), action(B2, SITE_B, HASH_B)],
    },
  ];
}

const NO_POLICY = {
  version: null,
  decision: "REQUIRE_APPROVAL",
  matched_rules: [],
  document_hash: null,
  reason: "no_policy",
};

describe.each([
  { org: ORG_A, pending: ACTION_A1, allowed: ACTION_A2, denied: A3 },
  { org: ORG_B, pending: B2, allowed: ACTION_B1, denied: null },
])("fake receipt, workspace $org", ({ org, pending, allowed, denied }) => {
  const api = () => {
    const fake = createFakeApi(orgs());
    fake.signInAs(org);
    return fake;
  };

  it("names the receipt rcpt_ and the action id, as the contract requires", async () => {
    for (const id of [pending, allowed, ...(denied === null ? [] : [denied])]) {
      expect((await api().getActionReceipt(id)).receipt_id).toBe(`rcpt_${id}`);
    }
  });

  it("an action left to a person carries the no-policy decision, with its closed reason", async () => {
    expect((await api().getActionReceipt(pending)).policy).toEqual(NO_POLICY);
  });

  it("an AUTHORIZED action without a person's decision was allowed by a named rule", async () => {
    const { policy } = await api().getActionReceipt(allowed);
    expect(policy.decision).toBe("ALLOW");
    expect(policy.version).toBeGreaterThanOrEqual(1);
    expect(policy.matched_rules.length).toBeGreaterThan(0);
    expect(policy.document_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(policy).not.toHaveProperty("reason");
  });

  it.runIf(denied !== null)(
    "a DENIED action without a person's decision was denied by a named rule",
    async () => {
      const { policy } = await api().getActionReceipt(denied ?? "");
      expect(policy.decision).toBe("DENY");
      expect(policy.matched_rules.length).toBeGreaterThan(0);
      expect(policy.document_hash).toMatch(/^[0-9a-f]{64}$/);
    },
  );

  it("an approved action keeps the no-policy decision: a person authorized it", async () => {
    const fake = api();
    await fake.decideApproval(pending, {
      decision: "approve",
      snapshot_hash: org === ORG_A ? HASH_A : HASH_B,
    });
    expect((await fake.getActionReceipt(pending)).policy).toEqual(NO_POLICY);
  });
});
