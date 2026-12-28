// Walk 11, W11-5: the kill switch can be found and heard by keyboard and screen reader.
// 1. An empty reason does not take the button out of the Tab order (aria-disabled, not disabled),
//    and pressing it sends nothing.
// 2. A stored change is said in a role=status region.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeAccountApi, type FakeAccountApi } from "../src/fake-account.js";
import type { KillSwitchRequest } from "../src/planned-account.js";
import { UsageAndSwitch } from "../src/UsageAndSwitch.js";
import { KEY_B, twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

function setup(org = ORG_A) {
  const fake = createFakeAccountApi(twoAccounts());
  fake.signInAs(org);
  const sent: KillSwitchRequest[] = [];
  const api: FakeAccountApi = {
    ...fake,
    setKillSwitch: (body) => {
      sent.push(body);
      return fake.setKillSwitch(body);
    },
  };
  return { fake, sent, api };
}
const STOP = "Pause all agents";
const reason = () => screen.getByLabelText<HTMLInputElement>(/^Reason/);

describe("the workspace switch button without a reason (W11-5)", () => {
  it("stays focusable and says it is unavailable, and pressing it sends nothing", async () => {
    const { api, sent } = setup();
    render(<UsageAndSwitch api={api} />);
    const stop = await screen.findByRole<HTMLButtonElement>("button", { name: STOP });
    expect(stop.disabled).toBe(false);
    expect(stop.getAttribute("aria-disabled")).toBe("true");
    stop.focus();
    expect(document.activeElement).toBe(stop);
    fireEvent.click(stop);
    fireEvent.change(reason(), { target: { value: "   " } });
    fireEvent.click(stop);
    expect(sent).toEqual([]);
    fireEvent.change(reason(), { target: { value: "key leaked" } });
    expect(stop.getAttribute("aria-disabled")).toBeNull();
  });
});

describe("a stored change is announced (W11-5)", () => {
  it("switching on and off is said in a status region", async () => {
    const { api, sent, fake } = setup(ORG_B);
    await fake.setKillSwitch({
      scope: "api_key",
      api_key_id: KEY_B,
      state: "on",
      reason: "earlier",
    });
    sent.length = 0;
    render(<UsageAndSwitch api={api} />);
    await screen.findByText(new RegExp(`^Key ${KEY_B}: switch on since`));
    const live = () => screen.getAllByRole("status").map((n) => n.textContent);
    expect(live()).not.toContain("All agents are now paused.");
    fireEvent.change(reason(), { target: { value: "stop" } });
    fireEvent.click(screen.getByRole("button", { name: STOP }));
    await screen.findByText(/^Agents paused since/);
    expect(live()).toContain("All agents are now paused.");
    fireEvent.change(reason(), { target: { value: "rotated" } });
    fireEvent.click(screen.getByRole("button", { name: "Resume agents" }));
    await screen.findByText(
      "Agents not paused here, but another pause above or below still applies.",
    );
    expect(live()).toContain("Agents are no longer paused.");
    expect(within(document.body).queryByText("All agents are now paused.")).toBeNull();
    expect(sent.map((s) => s.state)).toEqual(["on", "off"]);
    // A key's change is said with the key's name (C9, 8040398776).
    fireEvent.change(screen.getByLabelText(/^Why this key/), { target: { value: "rotated" } });
    fireEvent.click(screen.getByRole("button", { name: "Resume this key" }));
    await screen.findByText(new RegExp(`^Key ${KEY_B}: switch off since`));
    expect(live()).toContain("sample-agent is no longer paused.");
  });
});

describe("pressing an unavailable switch button, in two workspaces (C9, switch-aria)", () => {
  it.each([ORG_A, ORG_B])("workspace %s: aria-disabled and pressed sends nothing", async (org) => {
    const { api, sent } = setup(org);
    render(<UsageAndSwitch api={api} />);
    const stop = await screen.findByRole("button", { name: STOP });
    expect(stop.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(stop);
    fireEvent.submit(stop.closest("form") as HTMLFormElement);
    await Promise.resolve();
    expect(sent).toEqual([]);
    expect(screen.getByText(/^Agents not paused/)).toBeTruthy();
  });
});

describe("an unavailable switch button looks unavailable and says why when pressed (C12 S1, S2)", () => {
  it("the stylesheet dims aria-disabled buttons like disabled ones", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8");
    expect(css).toMatch(
      /button:disabled,\s*button\[aria-disabled="true"\]\s*\{[^}]*opacity: 0\.45/,
    );
  });

  it.each([ORG_A, ORG_B])(
    "workspace %s: pressing with no reason focuses the field and says why",
    async (org) => {
      const { api, sent } = setup(org);
      render(<UsageAndSwitch api={api} />);
      const stop = await screen.findByRole("button", { name: STOP });
      // What a screen reader hears when the field takes the focus: its description is already there.
      const heard: (string | null)[] = [];
      reason().addEventListener("focus", () => {
        heard.push(reason().getAttribute("aria-describedby"));
      });
      fireEvent.click(stop);
      expect(document.activeElement).toBe(reason());
      expect(heard).toEqual(["switch-reason-hint"]);
      // A second press while the hint shows says it again (the focus moves again).
      stop.focus();
      fireEvent.click(stop);
      expect(heard).toEqual(["switch-reason-hint", "switch-reason-hint"]);
      const hint = screen.getByText("Write a reason first. It is kept in the audit trail.");
      expect(reason().getAttribute("aria-describedby")).toBe(hint.id);
      fireEvent.change(reason(), { target: { value: "x" } });
      expect(screen.queryByText(/Write a reason first/)).toBeNull();
      expect(reason().getAttribute("aria-describedby")).toBeNull();
      expect(sent).toEqual([]);
    },
  );
});

describe("the key switch button follows its reason, in two workspaces (C9, switch-aria-key)", () => {
  it("workspace B (has a key): aria-disabled without a reason, gone with one", async () => {
    const { api, sent } = setup(ORG_B);
    render(<UsageAndSwitch api={api} />);
    const reasonBox = await screen.findByLabelText<HTMLInputElement>(/^Why this key/);
    const button = screen.getByRole("button", { name: /^(Pause|Resume) this key/ });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(button);
    expect(sent).toEqual([]);
    fireEvent.change(reasonBox, { target: { value: "   " } });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    fireEvent.change(reasonBox, { target: { value: "leak" } });
    expect(button.getAttribute("aria-disabled")).toBeNull();
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });

  it("workspace A (no key): there is no key switch to press, and B's key is not offered", async () => {
    const { api } = setup(ORG_A);
    render(<UsageAndSwitch api={api} />);
    await screen.findByText("No key to switch.");
    expect(screen.queryByRole("button", { name: /^(Pause|Resume) this key/ })).toBeNull();
    expect(screen.queryByText(new RegExp(KEY_B))).toBeNull();
  });
});
