import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createBrandingApi } from "../src/branding.js";
import { FAKE_NOTICE, FAKE_ORGS, createFakeClient } from "../src/dev/fake-client.js";
import { createPolicyApi, type PolicyVersion } from "../src/policy.js";
import { createPolicyPreviewApi } from "../src/policy-preview.js";
import { Root } from "../src/Root.js";

afterEach(cleanup);

const [A, B] = FAKE_ORGS;
const DRAFT = {
  schema: "levyrail.policy.v1",
  default: "REQUIRE_APPROVAL",
  rules: [{ id: "a-only-rule", effect: "DENY", when: { action_type: ["cms.*"] } }],
};
const ruleIds = (p: PolicyVersion) => ("document" in p ? p.document.rules.map((r) => r.id) : []);
const BRAND = { display_name: "Agency A", logo_url: null, accent_color: null, footer_text: null };

describe("the dev fake keeps the policy and the branding per workspace", () => {
  it("each workspace reads its own policy, preview and branding", async () => {
    const [a, b] = [createFakeClient(A), createFakeClient(B)];
    const [pa, pb] = [await createPolicyApi(a).getPolicy(), await createPolicyApi(b).getPolicy()];
    expect(pa.version).toBe(1);
    expect(ruleIds(pa)).toEqual(["no-payments"]);
    expect(pb.version).toBe(4);
    expect(ruleIds(pb)).toEqual(["newsletter-drafts", "publish-needs-a-person"]);

    const [va, vb] = await Promise.all(
      [a, b].map((c) => createPolicyPreviewApi(c).previewPolicy(DRAFT, 7)),
    );
    expect(va?.data[0]?.type).toBe("payment.send");
    expect(vb?.data[0]?.type).toBe("cms.create_draft");
    expect(vb?.data[0]?.decision_then).toBe("ALLOW");
    expect(vb?.require_approval_net).toBe(0);

    expect(await createBrandingApi(a).getReportBranding()).toBeNull();
    expect((await createBrandingApi(b).getReportBranding())?.display_name).toBe(
      "Second Sample Agency",
    );
  });

  it("a publish and a branding save in A change A only", async () => {
    const [a, b] = [createFakeClient(A), createFakeClient(B)];
    const published = await createPolicyApi(a).publishPolicy(DRAFT);
    expect(published.version).toBe(2);
    await createBrandingApi(a).setReportBranding(BRAND);

    const after = await createPolicyApi(a).getPolicy();
    expect(after.version).toBe(2);
    expect(ruleIds(after)).toEqual(["a-only-rule"]);
    expect((await createBrandingApi(a).getReportBranding())?.display_name).toBe("Agency A");

    const other = await createPolicyApi(b).getPolicy();
    expect(other.version).toBe(4);
    expect(ruleIds(other)).not.toContain("a-only-rule");
    expect((await createBrandingApi(b).getReportBranding())?.display_name).toBe(
      "Second Sample Agency",
    );
  });

  it("an org field in the branding body is not stored", async () => {
    const withOrg = { ...BRAND, org_id: A };
    const saved = await createBrandingApi(createFakeClient(B)).setReportBranding(withOrg);
    expect(saved).not.toHaveProperty("org_id");
  });

  it("after sign-out the policy and the branding are 401, not the last workspace's", async () => {
    const client = createFakeClient(B);
    await client.request("DELETE", "/v1/session");
    for (const read of [
      () => createPolicyApi(client).getPolicy(),
      () => createBrandingApi(client).getReportBranding(),
      () => createPolicyApi(client).publishPolicy(DRAFT),
    ])
      await expect(read()).rejects.toMatchObject({ problem: { status: 401 } });
  });

  it("the Policy screen of workspace B shows its own version and rules", async () => {
    window.history.replaceState(null, "", "/policy");
    render(
      <Root
        client={createFakeClient(B)}
        notice={FAKE_NOTICE}
        humanCheck={() => Promise.reject(new Error("unused"))}
      />,
    );
    await screen.findByText(/^Version 4/);
    await waitFor(() => {
      expect(document.querySelector('[data-rule="publish-needs-a-person"]')).not.toBeNull();
    });
    expect(document.querySelector('[data-rule="no-payments"]')).toBeNull();
  });
});
