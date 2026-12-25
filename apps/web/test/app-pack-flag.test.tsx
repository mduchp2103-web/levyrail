import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createFakeClient, FAKE_ORGS } from "../src/dev/fake-client.js";

/**
 * The evidence pack button reaches the owner's action receipt only with VITE_EVIDENCE_PACK=1: its
 * route is planned, so with the flag unset no user sees it (C7 on #2223). Two workspaces.
 */
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/approvals");
});

const [ORG_A, ORG_B] = FAKE_ORGS;
const RECEIPT = "/actions/00000000-0000-4000-8000-000000000a01/receipt";
const BUTTON = { name: "Download evidence pack" };

function open(org: (typeof FAKE_ORGS)[number]) {
  window.history.replaceState(null, "", RECEIPT);
  render(
    <App client={createFakeClient(org)} humanCheck={() => Promise.reject(new Error("not used"))} />,
  );
}

describe("the pack button on the action receipt follows its build flag", () => {
  it("flag unset: the receipt shows no button", async () => {
    vi.stubEnv("VITE_EVIDENCE_PACK", "");
    open(ORG_A);
    await screen.findByRole("region", { name: "Execution" });
    expect(screen.queryByRole("button", BUTTON)).toBeNull();
  });

  it("flag on: the button is on this workspace's receipt", async () => {
    vi.stubEnv("VITE_EVIDENCE_PACK", "1");
    open(ORG_A);
    await screen.findByRole("region", { name: "Execution" });
    expect(screen.getByRole("button", BUTTON)).toBeTruthy();
  });

  it("flag on: another workspace's receipt is not found, and has no button", async () => {
    vi.stubEnv("VITE_EVIDENCE_PACK", "1");
    open(ORG_B);
    await screen.findByText(/Not found\. The receipt does not exist or is not visible to you\./);
    expect(screen.queryByRole("button", BUTTON)).toBeNull();
  });
});
