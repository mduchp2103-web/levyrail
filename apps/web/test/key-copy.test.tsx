import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiKeys } from "../src/ApiKeys.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { Onboarding } from "../src/Onboarding.js";
import type { ActionList } from "../src/planned.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8").replace(
  /\/\*[^]*?\*\//g,
  "",
);
/** The declarations of the rule whose whole selector is `selector`. */
function rule(selector: string): string {
  const at = css.split("}").find((block) => (block.split("{")[0] ?? "").trim() === selector);
  return at?.split("{")[1] ?? "";
}

const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
afterEach(() => {
  cleanup();
  if (original === undefined) Reflect.deleteProperty(navigator, "clipboard");
  else Object.defineProperty(navigator, "clipboard", original);
  window.localStorage.clear();
});
function stubClipboard(writeText: (text: string) => Promise<void>) {
  const spy = vi.fn(writeText);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: spy } });
  return spy;
}

function account(org: string) {
  const fake = createFakeAccountApi(twoAccounts(), { maxKeys: 5 });
  fake.signInAs(org);
  return fake;
}

const pages = {
  "/settings/api-keys": async (org: string) => {
    render(<ApiKeys api={account(org)} />);
    await screen.findByRole("button", { name: "Create key" });
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));
  },
  "/start": (org: string) => {
    const fake = account(org);
    const api = {
      listActions: (): Promise<ActionList> => Promise.resolve({ data: [], next_cursor: null }),
      createApiKey: (body: Parameters<typeof fake.createApiKey>[0]) => fake.createApiKey(body),
    };
    render(<Onboarding api={api} userId={`user-${org}`} workspace="Sample workspace" />);
    fireEvent.click(screen.getByRole("button", { name: "Create the key for sample-agent" }));
    return Promise.resolve();
  },
};

describe.each(Object.entries(pages))("the one-time key on %s", (_path, open) => {
  describe.each([ORG_A, ORG_B])("org %s", (org) => {
    it("sits in its own block that holds the secret and nothing else", async () => {
      await open(org);
      const code = await screen.findByTestId("new-key");
      const secret = code.textContent;
      expect(secret).toMatch(/^lr_test_[0-9a-z]{8}_.{43}$/);
      expect(code.className).toBe("lr-secret");
      expect(code.children).toHaveLength(0);
      const done = screen.getByRole("button", { name: "I have copied it" });
      expect(code.contains(done)).toBe(false);
      expect(code.nextElementSibling).not.toBe(done);
      expect(code.parentElement?.contains(done)).toBe(false);
      expect(rule("code.lr-secret")).toMatch(/display:\s*block/);
      expect(rule("code.lr-secret")).toMatch(/user-select:\s*all/);
      expect(rule("code.lr-secret")).toMatch(/overflow-wrap:\s*anywhere/);
    });

    it("Copy key writes exactly the secret and says Copied.", async () => {
      const write = stubClipboard(() => Promise.resolve());
      await open(org);
      const secret = (await screen.findByTestId("new-key")).textContent;
      fireEvent.click(screen.getByRole("button", { name: "Copy key" }));
      const said = await screen.findByText("Copied.");
      expect(write).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith(secret);
      expect(said.closest('[aria-live="polite"]')).not.toBeNull();
      expect(screen.queryByText("Could not copy: select the key and copy it.")).toBeNull();
    });

    it("a refusing clipboard gives the fallback and never claims success", async () => {
      stubClipboard(() => Promise.reject(new Error("denied")));
      await open(org);
      await screen.findByTestId("new-key");
      fireEvent.click(screen.getByRole("button", { name: "Copy key" }));
      await screen.findByText("Could not copy: select the key and copy it.");
      expect(screen.queryByText("Copied.")).toBeNull();
    });

    it("no Clipboard API at all gives the fallback too", async () => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
      await open(org);
      await screen.findByTestId("new-key");
      fireEvent.click(screen.getByRole("button", { name: "Copy key" }));
      await screen.findByText("Could not copy: select the key and copy it.");
      expect(screen.queryByText("Copied.")).toBeNull();
    });
  });
});
