import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { PolicyApi, PolicyPublishApi, PolicyVersion } from "../src/policy.js";
import { PolicyScreen } from "../src/PolicyScreen.js";

/**
 * Web v3: the Policies page is made of the kit's parts (ops #5 8101556059): the policy in force
 * and the publish form each sit in a kit card, and their buttons are the kit's, not a style of
 * their own. Two workspaces, each with its own version.
 */
afterEach(cleanup);

const version = (n: number, hash: string): PolicyVersion => ({
  version: n,
  document_hash: hash,
  created_at: "2026-12-01T10:00:00Z",
  document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] },
});
const never: PolicyPublishApi["publishPolicy"] = () => new Promise(() => undefined);

describe.each([
  ["a", version(1, "a".repeat(64))],
  ["b", version(7, "b".repeat(64))],
])("Policies, workspace %s", (_, v) => {
  it("the policy in force and the publish form are kit cards; Review is the primary button", async () => {
    const api: PolicyApi = { getPolicy: () => Promise.resolve(v) };
    render(<PolicyScreen api={api} publish={{ publishPolicy: never }} />);
    const line = await screen.findByText(new RegExp(`^Version ${v.version ?? ""}, published`));
    expect(line.closest(".lr-card")).not.toBeNull();
    expect(screen.getByRole("region", { name: "Publish a version" }).className).toContain(
      "lr-card",
    );
    expect(screen.getByRole("button", { name: "Review before publishing" }).className).toContain(
      "lr-btn--primary",
    );
  });
});
