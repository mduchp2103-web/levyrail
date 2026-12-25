import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PolicyScreen } from "../src/PolicyScreen.js";
import type { PolicyApi, PolicyPublishApi, PolicyVersion } from "../src/policy.js";

/**
 * A fresh workspace's policy (sign-up publishes version 1: default `REQUIRE_APPROVAL`, no rules)
 * names itself in words, "Ask before every action.", and the screen shows no empty list of rules
 * (coordinator, levyrail-ops #5 8071371051; C5 8071589892). Two workspaces: A's fresh policy and
 * B's with a rule, each read on its own screen.
 */
afterEach(cleanup);

type Published = Extract<PolicyVersion, { version: number }>;
type Rules = Published["document"]["rules"];

/**
 * A published version. The type allows DENY or REQUIRE_APPROVAL as the default; an answer may
 * still carry another, which the screen names as sent, so such a case is cast.
 */
const policy = (fallback: string, rules: Rules, version = 1): PolicyVersion =>
  ({
    version,
    document_hash: "c".repeat(64),
    created_at: "2026-12-25T10:00:00.000Z",
    document: { schema: "levyrail.policy.v1", default: fallback, rules },
  }) as Published;

async function open(read: PolicyVersion) {
  const api: PolicyApi = { getPolicy: () => Promise.resolve(read) };
  const publish: PolicyPublishApi = { publishPolicy: () => new Promise(() => undefined) };
  render(<PolicyScreen api={api} publish={publish} />);
  await screen.findByText(/^When no rule matches:/);
}

const summary = () => document.querySelector("[data-policy-summary]");

describe("a policy with no rules says what every action gets", () => {
  it("workspace A, fresh: 'Ask before every action.' first, and no empty list of rules", async () => {
    await open(policy("REQUIRE_APPROVAL", []));
    expect(summary()?.textContent).toBe(
      "Ask before every action. This policy has no rules, so every action needs a person's approval.",
    );
    expect(summary()?.querySelector("strong")?.textContent).toBe("Ask before every action.");
    // The summary leads: it comes before the version line.
    const version = screen.getByText(/^Version 1, published/);
    expect(
      (summary()?.compareDocumentPosition(version) ?? 0) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain("Rules in the order of the document");
    expect(document.querySelector("section ul")).toBeNull();
    // The engine's line stays, word for word.
    expect(screen.getByText("When no rule matches: ask a person (REQUIRE_APPROVAL)")).toBeTruthy();
  });

  it.each([
    ["DENY", "Refuse every action. This policy has no rules, so every action is refused."],
    [
      "ALLOW",
      "Allow every action without asking. This policy has no rules, so no action waits for a person. Budgets and the kill switch still apply.",
    ],
    ["SOMETHING_NEW", "This policy has no rules: every action gets SOMETHING_NEW."],
  ])("default %s with no rules reads: %s", async (fallback, words) => {
    await open(policy(fallback, []));
    expect(summary()?.textContent).toBe(words);
    expect(document.body.textContent).not.toContain("Rules in the order of the document");
  });

  it("workspace B, with a rule: no summary, and the rules are listed as before", async () => {
    await open(
      policy(
        "REQUIRE_APPROVAL",
        [{ id: "small-posts", effect: "ALLOW", when: { action_type: ["wordpress.create_post"] } }],
        4,
      ),
    );
    expect(summary()).toBeNull();
    expect(document.body.textContent).not.toContain("Ask before every action");
    expect(document.body.textContent).toContain("Rules in the order of the document:");
    expect(document.querySelector('[data-rule="small-posts"]')).not.toBeNull();
  });
});
