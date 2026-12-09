import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createBrandingApi } from "../src/branding.js";
import { FAKE_NOTICE, FAKE_ORGS, createFakeClient } from "../src/dev/fake-client.js";
import { FAKE_ASSETS } from "../src/dev/fake-screens.js";
import { SAMPLE_SCREENS } from "../src/dev/sample-orgs.js";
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

  it("an org field in the branding body is a 400 and B's branding stays as it was", async () => {
    const api = createBrandingApi(createFakeClient(B));
    const withOrg = { ...BRAND, org_id: A };
    await expect(api.setReportBranding(withOrg)).rejects.toMatchObject({
      problem: {
        status: 400,
        code: "validation_failed",
        errors: [{ path: "/org_id", message: "unknown field" }],
      },
    });
    expect((await api.getReportBranding())?.display_name).toBe("Second Sample Agency");
  });

  it("a publish in one client of A leaves a fresh client of A on the seed", async () => {
    await createPolicyApi(createFakeClient(A)).publishPolicy(DRAFT);
    const fresh = await createPolicyApi(createFakeClient(A)).getPolicy();
    expect(fresh.version).toBe(1);
    expect(ruleIds(fresh)).toEqual(["no-payments"]);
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

describe("the dev fake checks policy and branding requests as the spec does", () => {
  const send = (path: string, body: unknown, method = "POST") =>
    createFakeClient(A).request(method, path, body);
  // Each request is closed: only the preview takes period_days.
  const body = (path: string, document: unknown) =>
    path.endsWith("/preview") ? { document, period_days: 7 } : { document };
  const refused = (status: number, code: string, errors?: unknown) => ({
    problem: { status, code, ...(errors === undefined ? {} : { errors }) },
  });

  it("the preview matches the draft's own DENY rule ids", async () => {
    const two = {
      ...DRAFT,
      rules: [
        ...DRAFT.rules,
        { id: "allow-x", effect: "ALLOW", when: {} },
        { id: "deny-y", effect: "DENY", when: {} },
      ],
    };
    const p = await createPolicyPreviewApi(createFakeClient(A)).previewPolicy(two, 30);
    expect(p.data[0]?.matched_rule_ids).toEqual(["a-only-rule", "deny-y"]);
  });

  it.each([undefined, 1, 14, "7"])("a preview with period_days %s is a 400", async (days) => {
    await expect(
      send("/v1/policy/preview", { document: DRAFT, period_days: days }),
    ).rejects.toMatchObject(
      refused(400, "validation_failed", [{ path: "/period_days", message: "must be 7 or 30" }]),
    );
  });

  it.each([null, { rules: [null] }, { rules: null }])(
    "a policy document %j is a 422 invalid_policy, for publish and preview",
    async (document) => {
      for (const path of ["/v1/policy/versions", "/v1/policy/preview"])
        await expect(send(path, body(path, document))).rejects.toMatchObject(
          refused(422, "invalid_policy"),
        );
    },
  );

  it.each([
    { rules: [] },
    { schema: "levyrail.policy.v1", rules: [] },
    { schema: "other", default: "DENY", rules: [] },
    { ...DRAFT, default: "ALLOW" },
    { ...DRAFT, rules: [{ id: "r", effect: "DENY", when: "cms.*" }] },
  ])("a policy document %j without a valid schema, default or when is a 422", async (document) => {
    for (const path of ["/v1/policy/versions", "/v1/policy/preview"])
      await expect(send(path, body(path, document))).rejects.toMatchObject(
        refused(422, "invalid_policy"),
      );
  });

  it("a preview body with an unknown field is a 400 naming it", async () => {
    await expect(
      send("/v1/policy/preview", { document: DRAFT, period_days: 7, org_id: "x" }),
    ).rejects.toMatchObject(
      refused(400, "validation_failed", [{ path: "/org_id", message: "unknown field" }]),
    );
  });

  it("a publish body with an unknown field is a 400 naming it, and nothing is published", async () => {
    const client = createFakeClient(A);
    await expect(
      client.request("POST", "/v1/policy/versions", { document: DRAFT, org_id: "x" }),
    ).rejects.toMatchObject(
      refused(400, "validation_failed", [{ path: "/org_id", message: "unknown field" }]),
    );
    expect((await createPolicyApi(client).getPolicy()).version).toBe(1);
  });

  it("a published document is stored as a copy of what the caller sent", async () => {
    const client = createFakeClient(A);
    const sent = structuredClone(DRAFT);
    await client.request("POST", "/v1/policy/versions", { document: sent });
    sent.rules.push({ id: "added-after", effect: "DENY", when: { action_type: ["x"] } });
    expect(ruleIds(await createPolicyApi(client).getPolicy())).toEqual(["a-only-rule"]);
  });

  it.each([
    [{ ...BRAND, display_name: "   " }, "/display_name"],
    [{ ...BRAND, display_name: "" }, "/display_name"],
    [{ display_name: "X", logo_url: null, accent_color: null }, "/footer_text"],
    [{ ...BRAND, logo_url: 5 }, "/logo_url"],
  ])("a branding body %j is a 400 naming %s", async (body, path) => {
    await expect(send("/v1/report/branding", body, "PUT")).rejects.toMatchObject(
      refused(400, "validation_failed", [expect.objectContaining({ path })]),
    );
  });
});

describe("the dev fake's made-up tokens", () => {
  it("say they are fake, and every sample wallet uses one of them", () => {
    expect(FAKE_ASSETS.map((a) => a.symbol)).toEqual(["USDC (fake)", "USDC (fake)"]);
    const assets = FAKE_ASSETS.map((a) => a.asset);
    for (const w of SAMPLE_SCREENS.flatMap((o) => o.wallets)) expect(assets).toContain(w.asset);
  });
});
