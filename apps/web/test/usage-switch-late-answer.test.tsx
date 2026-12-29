// The first reads of the usage page (usage, key list, kill switch) can answer after the page has
// unmounted (a test's cleanup, or a person leaving). Setting state then makes React read
// `window.event`; once jsdom is gone that threw ReferenceError as an unhandled rejection and failed
// an unrelated CI run (same pattern as the API keys page: C5 ops #5 8066922219, C11 8065456466).
// A late answer is now dropped. Two workspaces.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeAccountApi, type FakeAccountApi } from "../src/fake-account.js";
import { UsageAndSwitch } from "../src/UsageAndSwitch.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each([ORG_A, ORG_B])(
  "usage and switch, workspace %s: an answer after the page is gone",
  (org) => {
    it.each(["fails", "succeeds"] as const)("reads that %s late touch nothing", async (how) => {
      const fake = createFakeAccountApi(twoAccounts());
      fake.signInAs(org);
      let settle: (() => void) | undefined;
      const late = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const later = <T,>(read: () => Promise<T>) =>
        late.then(() => (how === "fails" ? Promise.reject(new Error("network")) : read()));
      const api: FakeAccountApi = {
        ...fake,
        getUsage: () => later(() => fake.getUsage()),
        listApiKeys: (cursor) => later(() => fake.listApiKeys(cursor)),
        getKillSwitch: () => later(() => fake.getKillSwitch()),
      };
      const caught: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        caught.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        render(<UsageAndSwitch api={api} />);
        expect(screen.getByRole("heading", { level: 1 })).toBeTruthy();
        cleanup();
        // As after a test file's teardown: no window to read.
        vi.stubGlobal("window", undefined);
        settle?.();
        for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
      } finally {
        vi.unstubAllGlobals();
        process.off("unhandledRejection", onUnhandled);
      }
      expect(caught).toEqual([]);
    });
  },
);
