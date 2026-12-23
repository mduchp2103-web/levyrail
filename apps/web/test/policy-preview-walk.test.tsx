import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PolicyPreview } from "../src/PolicyPreview.js";
import type { PolicyPreview as Preview } from "../src/policy-preview.js";

/**
 * Policies → Preview at 375 (first-run walk 8011723634, C2's OK 8011836138): the draft's label sits
 * above a full-width field, and each action's time reads for people with the exact instant in
 * `dateTime`; a time that is not a strict UTC instant shows as given.
 */
afterEach(cleanup);

const ID_1 = "00000000-0000-4000-8000-000000000001";
const ID_2 = "00000000-0000-4000-8000-000000000002";

const answer = (over: Partial<Preview> = {}): Preview => ({
  data: [
    {
      action_id: ID_1,
      type: "http.request",
      created_at: "2026-12-08T09:00:00.000Z",
      sandbox: false,
      decision_then: "ALLOW",
      decision_draft: "REQUIRE_APPROVAL",
      matched_rule_ids: ["ask-first"],
    },
    {
      action_id: ID_2,
      type: "payment.send",
      created_at: "2026-12-07T09:00:00.000Z",
      sandbox: false,
      decision_then: "REQUIRE_APPROVAL",
      decision_draft: "unreadable",
      matched_rule_ids: [],
    },
  ],
  totals: [
    { then: "ALLOW", draft: "REQUIRE_APPROVAL", count: 1 },
    { then: "REQUIRE_APPROVAL", draft: "unreadable", count: 1 },
  ],
  require_approval_net: 0,
  more: false,
  ...over,
});

const typeDoc = (text: string) => {
  fireEvent.change(screen.getByLabelText(/^Draft policy/), { target: { value: text } });
};
const run = () => fireEvent.click(screen.getByRole("button", { name: "Run preview" }));
const DOC = '{"schema":"levyrail.policy.v1","default":"DENY","rules":[]}';

const actionsTable = () => within(screen.getByRole("table", { name: "Actions" }));

describe("Policies → Preview for people", () => {
  it("each action's time reads as UTC words, the exact instant in dateTime", async () => {
    render(<PolicyPreview api={{ previewPolicy: () => Promise.resolve(answer()) }} />);
    typeDoc(DOC);
    run();
    await screen.findByRole("table", { name: "Actions" });
    const time = actionsTable().getByText("8 Dec 2026, 09:00 UTC");
    expect(time.tagName).toBe("TIME");
    expect(time.getAttribute("datetime")).toBe("2026-12-08T09:00:00.000Z");
  });

  it("a time that is not a strict UTC instant shows as given", async () => {
    const odd = answer();
    const rows = odd.data.map((r, i) => (i === 0 ? { ...r, created_at: "yesterday" } : r));
    render(
      <PolicyPreview api={{ previewPolicy: () => Promise.resolve({ ...odd, data: rows }) }} />,
    );
    typeDoc(DOC);
    run();
    await screen.findByRole("table", { name: "Actions" });
    const cell = actionsTable().getByText("yesterday");
    expect(cell.tagName).not.toBe("TIME");
    expect(cell.closest("td")).not.toBeNull();
  });

  it("the draft's label is a block above a full-width field", () => {
    render(<PolicyPreview api={{ previewPolicy: () => Promise.resolve(answer()) }} />);
    const field = screen.getByLabelText("Draft policy (JSON, the same document you publish)");
    expect(field.parentElement?.className).toBe("policy-preview-draft");
    const css = readFileSync(join(import.meta.dirname, "..", "src", "policy-preview.css"), "utf8");
    expect(css).toMatch(/\.policy-preview-draft\s*\{[^}]*display:\s*grid;/);
    expect(css).toMatch(/\.policy-preview-draft\s*>\s*textarea\s*\{[^}]*width:\s*100%;/);
  });
});
