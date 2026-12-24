import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { effectWords, PolicyScreen } from "../src/PolicyScreen.js";
import type { PolicyApi, PolicyPublishApi, PolicyVersion } from "../src/policy.js";

/** C5 walk 9 on the Policies screen, in C9's words (8031723750): W9-3 and W9-7. */
afterEach(cleanup);

const held = (fallback: "DENY" | "REQUIRE_APPROVAL"): PolicyVersion => ({
  version: 3,
  document_hash: "b".repeat(64),
  created_at: "2026-12-02T10:00:00.000Z",
  document: { schema: "levyrail.policy.v1", default: fallback, rules: [] },
});
function open(read: PolicyVersion) {
  const api: PolicyApi = { getPolicy: () => Promise.resolve(read) };
  const publish: PolicyPublishApi = { publishPolicy: () => new Promise(() => undefined) };
  render(<PolicyScreen api={api} publish={publish} />);
}

describe("W9-7: plain words first, the engine's term in brackets", () => {
  it.each([
    ["REQUIRE_APPROVAL", "ask a person (REQUIRE_APPROVAL)"],
    ["DENY", "refuse (DENY)"],
    ["ALLOW", "allow without asking (ALLOW)"],
    ["SOMETHING_NEW", "SOMETHING_NEW"],
  ])("%s reads %s", (effect, words) => {
    expect(effectWords(effect)).toBe(words);
  });

  it("the screen says what happens when no rule matches", async () => {
    open(held("DENY"));
    expect(await screen.findByText("When no rule matches: refuse (DENY)")).toBeTruthy();
  });

  it("the confirmation counts the rules that allow without asking", async () => {
    open(held("REQUIRE_APPROVAL"));
    await screen.findByText("When no rule matches: ask a person (REQUIRE_APPROVAL)");
    fireEvent.change(screen.getByLabelText(/^Policy document/), {
      target: { value: '{"schema":"levyrail.policy.v1","default":"DENY","rules":[]}' },
    });
    fireEvent.click(screen.getByRole("button", { name: "Review before publishing" }));
    expect(document.body.textContent).toContain(
      "0 rules, 0 of them allow without asking (ALLOW): no",
    );
  });
});

describe("W9-3: the field says where to start and what a document needs", () => {
  it("no spec reference; the note is the field's description", async () => {
    open(held("REQUIRE_APPROVAL"));
    const field = await screen.findByLabelText("Policy document (JSON)");
    expect(field).toHaveProperty("tagName", "TEXTAREA");
    const hint = document.getElementById(field.getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toBe(
      "Start from the current policy: open Preview and choose Use the current policy. A document needs schema, default and rules.",
    );
    expect(hint?.querySelector("strong")?.textContent).toBe("Use the current policy");
    expect(document.body.textContent).not.toContain("api-spec");
  });
});
