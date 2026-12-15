import { cleanup, render, screen } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { PolicyPreview } from "../src/PolicyPreview.js";
import type { PolicyVersion } from "../src/policy.js";

/**
 * #1337: 'Use the current policy' pressed before the screen's mount effects ran. The [api] effect
 * is there for another api (a new session or tenant), but its mount run also advanced the read
 * counter, so a read started by an early press came back "stale" and was dropped: the box stayed
 * empty with no notice (the policy-preview.test.tsx:470 flake). The screen is mounted after an
 * await, outside act(), and the press is made from a MutationObserver as soon as the button is on
 * the page, while those effects are still waiting. Two workspaces.
 */
afterEach(cleanup);

/** What the screen takes: the preview api and, here, the read of the current policy. */
type ScreenApi = Parameters<typeof PolicyPreview>[0]["api"];

const policy = (rule: string): PolicyVersion => ({
  version: 4,
  document_hash: "d".repeat(64),
  created_at: "2026-12-01T10:00:00.000Z",
  document: {
    schema: "levyrail.policy.v1",
    default: "DENY",
    rules: [{ id: rule, effect: "DENY" }],
  },
});

/** Mounts the screen after a resolved promise, so React does not flush its effects at once. */
function Later({ api }: { api: ScreenApi }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    void Promise.resolve().then(() => {
      setShown(true);
    });
  }, []);
  return shown ? <PolicyPreview api={api} /> : null;
}

describe.each([
  ["a", "no-payments-a"],
  ["b", "no-refunds-b"],
])("workspace %s", (_ws, rule) => {
  it("an early press of 'Use the current policy' still fills the box", async () => {
    let reads = 0;
    const api: ScreenApi = {
      previewPolicy: () => Promise.reject(new Error("unused")),
      getPolicy: () => {
        reads++;
        return Promise.resolve(policy(rule));
      },
    };
    let pressed = false;
    const observer = new MutationObserver(() => {
      const button = screen.queryByRole("button", { name: "Use the current policy" });
      if (pressed || button === null) return;
      pressed = true;
      button.click(); // a plain click: no act(), so nothing flushes the waiting effects first
    });
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      render(<Later api={api} />);
      await screen.findByText("Version 4 is in the draft box.");
    } finally {
      observer.disconnect();
    }
    expect(pressed).toBe(true);
    expect(reads).toBe(1);
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^Draft policy/).value).toContain(rule);
  });
});
