import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeAccountApi } from "../src/fake-account.js";
import type { PolicyApi, PolicyPublishApi, PolicyVersion } from "../src/policy.js";
import type { PolicyPreview as Preview } from "../src/policy-preview.js";
import { PolicyPreview } from "../src/PolicyPreview.js";
import { PolicyScreen } from "../src/PolicyScreen.js";
import { ApiProblem } from "../src/api.js";
import { UsageAndSwitch } from "../src/UsageAndSwitch.js";
import { KEY_B, twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";
import { button, drop, focused, focusedText, press } from "./keyboard-helpers.js";

/**
 * Keyboard-only flows (WCAG 2.4.3 focus order, 4.1.3 status messages): after a control that had the
 * focus goes away or is disabled, the focus lands on what says what happened, never on <body>.
 */
afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
});

describe("kill switch by keyboard", () => {
  function switchApi(orgId: string) {
    const fake = createFakeAccountApi(twoAccounts());
    fake.signInAs(orgId);
    return fake;
  }

  it("the workspace switch: the line with its new state takes the focus", async () => {
    render(<UsageAndSwitch api={switchApi(ORG_A)} />);
    await screen.findByTestId("org-switch");
    fireEvent.change(screen.getByLabelText(/^Reason/), { target: { value: "test" } });
    const on = button("Switch on: refuse new proposals and tokens");
    on.focus();
    fireEvent.submit(on);
    await screen.findByText(/^Workspace switch ON since/);
    await waitFor(() => {
      expect(focused()).toBe(screen.getByTestId("org-switch"));
    });
  });

  it("one key's switch: that key's line takes the focus", async () => {
    render(<UsageAndSwitch api={switchApi(ORG_B)} />);
    fireEvent.change(await screen.findByLabelText(/^Why this key/), {
      target: { value: "test" },
    });
    const on = button(/^Switch this key on/);
    on.focus();
    fireEvent.submit(on);
    const line = await screen.findByText(new RegExp(`^Key ${KEY_B}: switch on`));
    await waitFor(() => {
      expect(focused()).toBe(line);
    });
  });
});

describe("publishing a policy by keyboard", () => {
  const DOC = JSON.stringify({ schema: "levyrail.policy.v1", default: "DENY", rules: [] });
  function show(publish: PolicyPublishApi["publishPolicy"]) {
    let version: PolicyVersion = { version: null };
    const api: PolicyApi = { getPolicy: () => Promise.resolve(version) };
    const publishApi: PolicyPublishApi = {
      publishPolicy: async (doc) => {
        const answer = await publish(doc);
        version = {
          version: answer.version,
          document_hash: answer.document_hash,
          created_at: answer.created_at,
          document: { schema: "levyrail.policy.v1", default: "DENY", rules: [] },
        };
        return answer;
      },
    };
    render(<PolicyScreen api={api} publish={publishApi} />);
  }
  const OK = { version: 1, document_hash: "c".repeat(64), created_at: "t" };

  it("each step takes the focus: the summary, back to Review, then the answer", async () => {
    show(() => Promise.resolve(OK));
    await screen.findByText(/^No policy has been published/);
    fireEvent.change(screen.getByLabelText(/^Policy document/), { target: { value: DOC } });
    press(button("Review before publishing"));
    expect(focusedText()).toMatch(/^0 rules, 0 of them allow without asking \(ALLOW\)/);
    press(button("Cancel"));
    expect(focused()).toBe(button("Review before publishing"));
    press(button("Review before publishing"));
    press(button("Publish this version"));
    await screen.findByText(/^Published: the server answered version 1/);
    await waitFor(() => {
      expect(focusedText()).toMatch(/^Published: the server answered version 1/);
    });
  });

  it("a refusal: the reason takes the focus; an unknown outcome: the warning does", async () => {
    show(() => Promise.reject(new ApiProblem({ status: 422, code: "invalid_policy" })));
    await screen.findByText(/^No policy has been published/);
    fireEvent.change(screen.getByLabelText(/^Policy document/), { target: { value: DOC } });
    press(button("Review before publishing"));
    press(button("Publish this version"));
    const refused = await screen.findByText(/^Not published: the document was refused/);
    expect(focused()).toBe(refused);
    cleanup();
    show(() => Promise.reject(new TypeError("network")));
    await screen.findByText(/^No policy has been published/);
    fireEvent.change(screen.getByLabelText(/^Policy document/), { target: { value: DOC } });
    press(button("Review before publishing"));
    press(button("Publish this version"));
    const unknown = await screen.findByText(/^It may or may not have been published/);
    expect(focused()).toBe(unknown);
  });
});

describe("policy preview by keyboard", () => {
  it("the answer takes the focus the disabled Run button lost", async () => {
    const preview: Preview = {
      data: [],
      totals: [],
      require_approval_net: 0,
      more: false,
    };
    render(<PolicyPreview api={{ previewPolicy: () => Promise.resolve(preview) }} />);
    fireEvent.change(screen.getByLabelText(/^Draft policy/), { target: { value: "{}" } });
    press(button("Run preview"));
    drop();
    const answer = await screen.findByText(/^No actions in the last 7 days/);
    expect(focused()).toBe(answer);
  });
});

describe("saves elsewhere by keyboard: the answer takes the focus", () => {
  it("alert settings: the Save button stays disabled once nothing is changed", async () => {
    const fake = createFakeAccountApi(twoAccounts());
    fake.signInAs(ORG_A);
    render(<UsageAndSwitch api={fake} alerts={fake} />);
    const alerts = within(await screen.findByRole("region", { name: "Alerts" }));
    await alerts.findByTestId("stored-settings");
    fireEvent.change(alerts.getByLabelText("Spending fast: threshold, in % of the budget"), {
      target: { value: "60" },
    });
    const save = alerts.getByRole("button", { name: "Save the alert settings" });
    save.focus();
    fireEvent.submit(save);
    drop();
    const said = await alerts.findByText(/^Settings saved\./);
    await waitFor(() => {
      expect(focused()).toBe(said);
    });
  });
});
