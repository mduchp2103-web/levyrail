// The policy step counts a version the org published itself: every org starts with a default
// version 1, so version 1 is not done (C3 7618721116, api-spec §4.17). Two orgs.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { PolicyVersion } from "../src/policy.js";
import { type SetupApi, SetupChecklist } from "../src/SetupChecklist.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

const version = (n: number): PolicyVersion =>
  ({
    version: n,
    document_hash: "sha256:" + "b".repeat(64),
    created_at: "2026-12-01T09:00:00Z",
    document: { version: 1, rules: [], default_effect: "REQUIRE_APPROVAL" },
  }) as unknown as PolicyVersion;

const api = (policy: PolicyVersion): SetupApi => ({
  listApiKeys: () => Promise.resolve({ data: [], next_cursor: null }),
  listChatIdentities: () => Promise.resolve({ identities: [] }),
  getPolicy: () => Promise.resolve(policy),
});
const state = () => screen.getByTestId("setup-policy").getAttribute("data-state");

describe("the policy step", () => {
  it.each([
    [ORG_A, 1, "todo"],
    [ORG_B, 1, "todo"],
    [ORG_A, 2, "done"],
    [ORG_B, 7, "done"],
  ])("%s with policy version %i: %s", async (_org, n, expected) => {
    render(<SetupChecklist api={api(version(n))} actionSeen={false} keyMade={false} />);
    await waitFor(() => {
      expect(state()).not.toBe("checking");
    });
    expect(state()).toBe(expected);
  });
});
