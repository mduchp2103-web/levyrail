// A sandbox action is labelled SANDBOX on its receipt, on the action page and in the policy
// preview (ADR-014 §2.6, §2.5). The label says what `sandbox: true` means and no more: it never
// says the agent's own call had no effect. `false` and a missing flag show no label.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import { PolicyPreview } from "../src/PolicyPreview.js";
import { createPolicyPreviewApi, type PolicyPreview as Preview } from "../src/policy-preview.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_A2, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const NOTE =
  "SANDBOX: proposed with a sandbox key. Its cost is counted against the sandbox budget, not the real one, and Levyrail made no managed call for it. That does not mean the agent's own call had no effect. Its receipt cannot be made public.";

/** A flag the server could send: a boolean, missing, or (from a broken answer) something else. */
type Flag = boolean | "absent" | "true" | 1;

/**
 * The fake signed in as `org`; the receipt of `sandboxed` carries `sandbox: true` and a type a
 * sandbox key may propose (ADR-014 §2.4), the others carry `other`.
 */
function apiFor(org: string, sandboxed: string, other: Flag = false) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  const getActionReceipt = async (id: string) => {
    const r = await fake.getActionReceipt(id);
    if (id === sandboxed) return { ...r, type: "http.request", sandbox: true };
    return other === "absent" ? r : { ...r, sandbox: other as boolean };
  };
  return { ...fake, getActionReceipt };
}

describe("the receipt of a sandbox action", () => {
  it("is labelled in the summary line and says what the label means", async () => {
    render(<ReceiptPage api={apiFor(ORG_A, ACTION_A1)} id={ACTION_A1} />);
    await screen.findByRole("region", { name: "Execution" });
    expect(screen.getByText(/· action /).textContent).toMatch(/ · SANDBOX · action /);
    expect(screen.getByRole("note").textContent).toBe(NOTE);
  });

  it.each<[string, Flag]>([
    ["false", false],
    ["missing", "absent"],
    ['"true" (a string)', "true"],
    ["1", 1],
  ])("with the flag %s shows no label", async (_, other) => {
    render(<ReceiptPage api={apiFor(ORG_A, ACTION_A1, other)} id={ACTION_A2} />);
    await screen.findByRole("region", { name: "Execution" });
    expect(document.body.textContent).not.toContain("SANDBOX");
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("in the second workspace, only its own sandbox action is labelled", async () => {
    render(<ReceiptPage api={apiFor(ORG_B, ACTION_B1)} id={ACTION_B1} />);
    await screen.findByRole("region", { name: "Execution" });
    expect(screen.getByRole("note").textContent).toBe(NOTE);
    cleanup();
    // Org A's action, read with Org A's session while Org B has a sandbox action: no label.
    render(<ReceiptPage api={apiFor(ORG_A, ACTION_B1)} id={ACTION_A1} />);
    await screen.findByRole("region", { name: "Execution" });
    expect(document.body.textContent).not.toContain("SANDBOX");
  });
});

describe("the action page of a sandbox action", () => {
  it("puts the label in the heading and the meaning under it", async () => {
    render(<ActionDetail api={apiFor(ORG_A, ACTION_A1)} id={ACTION_A1} />);
    const h = await screen.findByRole("heading", { level: 1, name: (name) => name !== "Action" });
    expect(h.textContent).toBe("HTTP request · SANDBOX");
    expect(screen.getByRole("note").textContent).toBe(NOTE);
  });

  it.each<[string, Flag]>([
    ["false", false],
    ["missing", "absent"],
    ['"true" (a string)', "true"],
    ["1", 1],
  ])("with the flag %s has no label", async (_, other) => {
    render(<ActionDetail api={apiFor(ORG_A, ACTION_A1, other)} id={ACTION_A2} />);
    const h = await screen.findByRole("heading", { level: 1, name: (name) => name !== "Action" });
    expect(h.textContent).toBe("Publish a WordPress post");
    expect(document.body.textContent).not.toContain("SANDBOX");
  });
});

const row = (id: string, sandbox: unknown) => ({
  action_id: id,
  type: "http.request",
  created_at: "2026-12-08T09:00:00.000Z",
  sandbox,
  decision_then: "ALLOW",
  decision_draft: "REQUIRE_APPROVAL",
  matched_rule_ids: [],
});
const answerOf = (data: unknown[]) => ({
  data,
  totals: [{ then: "ALLOW", draft: "REQUIRE_APPROVAL", count: data.length }],
  require_approval_net: data.length,
  more: false,
});
const previewOf = (answer: unknown) =>
  createPolicyPreviewApi({
    request: () => Promise.resolve(answer as never),
    resetScope: () => undefined,
  });
const runPreview = () => {
  fireEvent.change(screen.getByLabelText(/^Draft policy/), {
    target: { value: '{"schema":"levyrail.policy.v1","default":"DENY","rules":[]}' },
  });
  fireEvent.click(screen.getByRole("button", { name: "Run preview" }));
};
const ID_1 = "00000000-0000-4000-8000-000000000001";
const ID_2 = "00000000-0000-4000-8000-000000000002";

describe("the policy preview", () => {
  it("marks a sandbox row and says what the mark means", async () => {
    render(<PolicyPreview api={previewOf(answerOf([row(ID_1, true), row(ID_2, false)]))} />);
    runPreview();
    const table = await screen.findByRole("table", { name: "Actions" });
    const [, first, second] = within(table).getAllByRole("row");
    expect(within(first as HTMLElement).getAllByRole("cell")[1]?.textContent).toBe(
      "http.request · SANDBOX",
    );
    expect(within(second as HTMLElement).getAllByRole("cell")[1]?.textContent).toBe("http.request");
    expect(screen.getByText(/^Rows marked SANDBOX/).textContent).toBe(
      "Rows marked SANDBOX were proposed with a sandbox key. The draft policy is applied to them like any other action.",
    );
  });

  it("with no sandbox row (false or missing) shows no mark", async () => {
    const plain: Preview["data"][number] = { ...row(ID_1, false), sandbox: false } as never;
    const missing = { ...row(ID_2, false) } as Record<string, unknown>;
    delete missing["sandbox"];
    render(<PolicyPreview api={previewOf(answerOf([plain, missing]))} />);
    runPreview();
    await screen.findByRole("table", { name: "Actions" });
    expect(document.body.textContent).not.toContain("SANDBOX");
  });

  it("does not read a flag that is not a boolean", async () => {
    render(<PolicyPreview api={previewOf(answerOf([row(ID_1, "yes")]))} />);
    runPreview();
    await screen.findByText("The preview could not be run (invalid_response).");
    expect(screen.queryByRole("table")).toBeNull();
  });
});
