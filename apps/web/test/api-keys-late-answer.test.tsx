// The key list's first read can fail after the page has unmounted (a test's cleanup, or a person
// leaving). Setting state then makes React read `window.event`; once jsdom is gone that threw
// ReferenceError as an unhandled rejection and failed an unrelated CI run (C11, ops #5 8065456466,
// run 51778758381). A late answer is now dropped. Two workspaces.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiKeys } from "../src/ApiKeys.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each([ORG_A, ORG_B])("API keys, workspace %s: an answer after the page is gone", (org) => {
  it.each(["fails", "succeeds"] as const)("a read that %s late touches nothing", async (how) => {
    const fake = createFakeAccountApi(twoAccounts());
    fake.signInAs(org);
    let settle: (() => void) | undefined;
    const late = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const listApiKeys: typeof fake.listApiKeys = (cursor) =>
      late.then(() =>
        how === "fails" ? Promise.reject(new Error("network")) : fake.listApiKeys(cursor),
      );
    const caught: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      caught.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      render(<ApiKeys api={{ ...fake, listApiKeys }} />);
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
});
