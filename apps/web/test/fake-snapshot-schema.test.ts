import { describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ORG_A, twoOrgs } from "./fixtures.js";

describe("the fake's snapshot schema follows the kind of the action", () => {
  it("a site and post action keeps levyrail.cms_publish.v1", async () => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(ORG_A);
    expect((await fake.getActionReceipt(ACTION_A1)).snapshot.schema).toBe(
      "levyrail.cms_publish.v1",
    );
  });

  it("a generic action is levyrail.action.v1 (ADR-006 §2.8)", async () => {
    const orgs = twoOrgs();
    const delegated = orgs[0]?.actions[0];
    if (!delegated) throw new Error("fixture");
    Object.assign(delegated.status, { workflow_id: null, site_id: null, post_id: null });
    Object.assign(delegated, { target: { host: "api.example.com" } });
    const fake = createFakeApi(orgs);
    fake.signInAs(ORG_A);
    expect((await fake.getActionReceipt(ACTION_A1)).snapshot.schema).toBe("levyrail.action.v1");
  });

  it.each([
    ["a site alone", { post_id: null }],
    ["a post alone", { site_id: null }],
  ])("%s: the schema follows the target kind, never one without the other", async (_, over) => {
    const orgs = twoOrgs();
    const action = orgs[0]?.actions[0];
    if (!action) throw new Error("fixture");
    Object.assign(action.status, over);
    const fake = createFakeApi(orgs);
    fake.signInAs(ORG_A);
    const receipt = await fake.getActionReceipt(ACTION_A1);
    expect(receipt.snapshot.schema).toBe(
      "kind" in receipt.target && receipt.target.kind === "generic"
        ? "levyrail.action.v1"
        : "levyrail.cms_publish.v1",
    );
  });
});
