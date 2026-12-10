import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApiClient } from "../src/api.js";
import { ChatAccounts } from "../src/ChatAccounts.js";
import { EmailCheck, createEmailCheckApi, forgetEmailCheckToken } from "../src/EmailCheck.js";
import { NotificationSettings } from "../src/NotificationSettings.js";
import type {
  ChatApi,
  ChatIdentity,
  NotificationSettings as Settings,
} from "../src/notifications.js";
import { button, focused } from "./keyboard-helpers.js";

/**
 * After an asynchronous answer a screen moves the focus only if it was lost (focus.ts): a keyboard
 * user who went elsewhere while the request was in flight keeps their place. Two workspaces each.
 */
afterEach(cleanup);
beforeEach(() => {
  forgetEmailCheckToken();
  window.history.replaceState(null, "", "/");
});

function deferred<T>() {
  const d = {} as { promise: Promise<T>; resolve: (v: T) => void };
  d.promise = new Promise<T>((res) => Object.assign(d, { resolve: res }));
  return d;
}
const withElsewhere = (screenUnderTest: ReactNode) =>
  render(
    <>
      <button type="button">Elsewhere</button>
      {screenUnderTest}
    </>,
  );
/** Presses a button by keyboard, then moves on to "Elsewhere" while the answer is awaited. */
function pressThenMoveOn(name: string) {
  const pressed = button(name);
  pressed.focus();
  fireEvent.click(pressed);
  const elsewhere = button("Elsewhere");
  elsewhere.focus();
  return elsewhere;
}

describe.each(["a", "b"])("workspace %s", (ws) => {
  const identity = (state: ChatIdentity["state"]): ChatIdentity => ({
    id: `00000000-0000-4000-8000-00000000000${ws === "a" ? "1" : "2"}`,
    provider: "telegram",
    destination_label: `@${ws}_tg`,
    state,
    linked_at: "2026-12-08T10:00:00Z",
    revoked_at: null,
  });
  const chatApi = (change: Partial<ChatApi>): ChatApi => ({
    createChatLink: () =>
      Promise.resolve({ code: "7K3M9QX2RB", expires_at: "2026-12-08T10:10:00Z" }),
    listChatIdentities: () => Promise.resolve({ identities: [identity("pending")] }),
    confirmChatIdentity: () => Promise.resolve(identity("live")),
    revokeChatIdentity: () => Promise.reject(new Error("not in this test")),
    ...change,
  });

  it("chat accounts: a new code does not take the focus back", async () => {
    const answer = deferred<Awaited<ReturnType<ChatApi["createChatLink"]>>>();
    withElsewhere(<ChatAccounts api={chatApi({ createChatLink: () => answer.promise })} />);
    await screen.findByText(`Telegram @${ws}_tg`);
    const elsewhere = pressThenMoveOn("Link a Telegram account");
    answer.resolve({ code: "7K3M9QX2RB", expires_at: "2026-12-08T10:10:00Z" });
    await screen.findByTestId("chat-code");
    expect(focused()).toBe(elsewhere);
  });

  it("chat accounts: a confirmed account does not take the focus back", async () => {
    const answer = deferred<ChatIdentity>();
    let live = false;
    const api = chatApi({
      listChatIdentities: () =>
        Promise.resolve({ identities: [identity(live ? "live" : "pending")] }),
      confirmChatIdentity: () => answer.promise.then((i) => ((live = true), i)),
    });
    withElsewhere(<ChatAccounts api={api} />);
    await screen.findByText(/waiting for your confirmation/);
    const elsewhere = pressThenMoveOn(`Confirm @${ws}_tg is mine`);
    answer.resolve(identity("live"));
    await screen.findByText(/^linked/);
    expect(focused()).toBe(elsewhere);
  });

  it("chat accounts: 'I have sent it' does not take the focus back after the reload", async () => {
    let lists = 0;
    const second = deferred<{ identities: ChatIdentity[] }>();
    const api = chatApi({
      listChatIdentities: () =>
        ++lists === 1 ? Promise.resolve({ identities: [] }) : second.promise,
    });
    withElsewhere(<ChatAccounts api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Link a Telegram account" }));
    await screen.findByTestId("chat-code");
    const elsewhere = pressThenMoveOn("I have sent it");
    second.resolve({ identities: [identity("pending")] });
    await screen.findByText(/waiting for your confirmation/);
    expect(focused()).toBe(elsewhere);
  });

  it("notification settings: 'Discard changes' does not take the focus back", async () => {
    const START: Settings = { chat_enabled: false, chat_ceiling: null, destinations: [] };
    let reads = 0;
    const second = deferred<Settings>();
    withElsewhere(
      <NotificationSettings
        api={{
          getNotificationSettings: () =>
            ++reads === 1 ? Promise.resolve(structuredClone(START)) : second.promise,
          putNotificationSettings: () => Promise.reject(new Error("not in this test")),
          createEmailCheck: () => Promise.reject(new Error("not in this test")),
        }}
      />,
    );
    await screen.findByRole("button", { name: "Discard changes" });
    const elsewhere = pressThenMoveOn("Discard changes");
    second.resolve(structuredClone(START));
    await screen.findByRole("button", { name: "Discard changes" });
    await new Promise((r) => setTimeout(r, 0));
    expect(reads).toBe(2);
    expect(focused()).toBe(elsewhere);
  });

  it("e-mail check: the answer does not take the focus back", async () => {
    window.history.replaceState(null, "", `/settings/notifications/email#token=tok-${ws}`);
    const answer = deferred<unknown>();
    const api: ApiClient = { resetScope() {}, request: () => answer.promise as Promise<never> };
    withElsewhere(<EmailCheck api={createEmailCheckApi(api)} />);
    await screen.findByRole("button", { name: "Confirm this address" });
    const elsewhere = pressThenMoveOn("Confirm this address");
    answer.resolve({ state: "verified" });
    await screen.findByText(/^The address is confirmed/);
    expect(focused()).toBe(elsewhere);
  });

  it("a keyboard refresh that fails puts the focus on the title, not on the page body", async () => {
    let down = false;
    const chat: ChatApi = {
      createChatLink: () => Promise.reject(new Error("unused")),
      listChatIdentities: () =>
        down ? Promise.reject(new TypeError(`network ${ws}`)) : Promise.resolve({ identities: [] }),
      confirmChatIdentity: () => Promise.reject(new Error("unused")),
      revokeChatIdentity: () => Promise.reject(new Error("unused")),
    };
    render(<ChatAccounts api={chat} />);
    await screen.findByText("No chat accounts linked.");
    down = true;
    const refresh = button("Refresh the list");
    refresh.focus();
    fireEvent.click(refresh);
    await screen.findByText(/Could not load your chat accounts/);
    // ChatAccounts moves the focus in a passive effect after the commit: wait for it.
    await waitFor(
      () => {
        expect(focused()?.textContent).toBe("Your chat accounts");
      },
      { timeout: 5000 },
    );
  });
});
