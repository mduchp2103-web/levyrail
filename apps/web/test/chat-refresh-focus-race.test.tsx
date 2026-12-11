import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ChatAccounts } from "../src/ChatAccounts.js";
import type { ChatApi } from "../src/notifications.js";
import { button, focused } from "./keyboard-helpers.js";

/**
 * Issue #1300. A keyboard refresh that fails puts the focus on the title even when the press
 * comes right after the list is drawn, before React has run that drawing's effects (a slow CI
 * machine). Here the press is made from a MutationObserver, which runs as soon as the list is
 * on the page, while those effects are still waiting. Two workspaces.
 */
afterEach(cleanup);

describe.each(["a", "b"])("workspace %s", (ws) => {
  it("a refresh pressed before the drawn list's effects ran still moves the lost focus to the title", async () => {
    let down = false;
    const chat: ChatApi = {
      createChatLink: () => Promise.reject(new Error("unused")),
      listChatIdentities: () =>
        down ? Promise.reject(new TypeError(`network ${ws}`)) : Promise.resolve({ identities: [] }),
      confirmChatIdentity: () => Promise.reject(new Error("unused")),
      revokeChatIdentity: () => Promise.reject(new Error("unused")),
    };
    let pressed = false;
    const observer = new MutationObserver(() => {
      if (pressed || screen.queryByText("No chat accounts linked.") === null) return;
      pressed = true;
      down = true;
      const refresh = button("Refresh the list");
      refresh.focus();
      refresh.click(); // a plain click: no act(), so nothing flushes the waiting effects first
    });
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      render(<ChatAccounts api={chat} />);
      await screen.findByText(/Could not load your chat accounts/);
    } finally {
      observer.disconnect();
    }
    expect(pressed).toBe(true);
    await waitFor(() => {
      expect(focused()?.textContent).toBe("Your chat accounts");
    });
  });
});
