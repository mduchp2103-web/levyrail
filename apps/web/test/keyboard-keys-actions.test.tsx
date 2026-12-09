import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { ApiKeys } from "../src/ApiKeys.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { createFakeApi } from "../src/fake-api.js";
import { type Draft, ResolveUnknown } from "../src/ResolveUnknown.js";
import { twoAccounts } from "./fixtures-account.js";
import { ACTION_A1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";
import { button, focused, focusedText, press } from "./keyboard-helpers.js";

/**
 * Keyboard-only flows (WCAG 2.4.3 focus order, 4.1.3 status messages): after a control that had the
 * focus goes away or is disabled, the focus lands on what says what happened, never on <body>.
 */
afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
});

describe("API keys by keyboard", () => {
  function keysApi(orgId: string) {
    const fake = createFakeAccountApi(twoAccounts(), { maxKeys: 5 });
    fake.signInAs(orgId);
    return fake;
  }

  it("a new key: the focus goes to the page title, and back to it after 'I have copied it'", async () => {
    render(<ApiKeys api={keysApi(ORG_A)} />);
    await screen.findByText("No keys yet.");
    press(button("Create key"));
    await screen.findByTestId("new-key");
    await waitFor(() => {
      expect(focused()).toBe(screen.getByRole("heading", { name: "API keys" }));
    });
    press(button("I have copied it"));
    expect(focused()).toBe(screen.getByRole("heading", { name: "API keys" }));
  });

  it("revoke: the question takes the focus; keeping or confirming returns it to the title", async () => {
    render(<ApiKeys api={keysApi(ORG_B)} />);
    await screen.findByText("lr_test_bbbbbbbb…");
    press(button("Revoke"));
    expect(focused()).toBe(screen.getByRole("alertdialog", { name: "Confirm revoke" }));
    press(button("Keep the key"));
    expect(focused()).toBe(screen.getByRole("heading", { name: "API keys" }));
    press(button("Revoke"));
    press(button(/^Confirm: revoke/));
    await screen.findByText(/^revoked /);
    await waitFor(() => {
      expect(focused()).toBe(screen.getByRole("heading", { name: "API keys" }));
    });
  });
});

describe("action detail by keyboard", () => {
  function actionApi() {
    const orgs = twoOrgs();
    Object.assign(orgs[0]?.actions[0] ?? {}, { content: { title: "Hours", content: "x" } });
    const fake = createFakeApi(orgs);
    fake.signInAs(ORG_A);
    return fake;
  }

  it("after a decision the page reloads: the notice takes the focus", async () => {
    render(<ActionDetail api={actionApi()} id={ACTION_A1} />);
    press(await screen.findByRole("button", { name: "Approve this version" }));
    const notice = await screen.findByText("Approved.");
    await waitFor(() => {
      expect(focused()).toBe(notice);
    });
  });

  it("'Keep the action' gives the focus back to 'Cancel this action'", async () => {
    render(<ActionDetail api={actionApi()} id={ACTION_A1} />);
    press(await screen.findByRole("button", { name: "Cancel this action" }));
    expect(focusedText()).toBe("Keep the action");
    press(button("Keep the action"));
    expect(focused()).toBe(button("Cancel this action"));
  });

  it("settling an UNKNOWN: 'Go back' gives the focus back to 'Review'", () => {
    const draft: Draft = { resolution: "confirmed_not_written", note: "Looked at the log." };
    render(<ResolveUnknown draft={draft} onDraft={() => undefined} onConfirm={() => undefined} />);
    press(button("Review"));
    expect(focusedText()).toBe("Go back");
    press(button("Go back"));
    expect(focused()).toBe(button("Review"));
  });
});
