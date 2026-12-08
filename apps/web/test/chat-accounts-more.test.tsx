import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ChatAccounts } from "../src/ChatAccounts.js";
import type { ChatApi, ChatIdentity } from "../src/notifications.js";

afterEach(cleanup);

const live = (n: number, label: string): ChatIdentity => ({
  id: `00000000-0000-4000-8000-00000000000${String(n)}`,
  provider: "telegram",
  destination_label: label,
  state: "live",
  linked_at: "2026-12-08T10:00:00Z",
  revoked_at: null,
});
const reject = () => Promise.reject(new Error("not in this test"));
function api(change: Partial<ChatApi>): ChatApi {
  return {
    createChatLink: () =>
      Promise.resolve({ code: "7K3M9QX2RB", expires_at: "2026-12-08T10:10:00Z" }),
    listChatIdentities: () => Promise.resolve({ identities: [live(1, "@ben_tg")] }),
    confirmChatIdentity: reject,
    revokeChatIdentity: reject,
    ...change,
  };
}
const click = (name: string) => {
  fireEvent.click(screen.getByRole("button", { name }));
};

describe("chat accounts: focus, discarding a code, stale answers", () => {
  it("a new code takes the focus", async () => {
    render(<ChatAccounts api={api({})} />);
    await screen.findByText("Telegram @ben_tg");
    click("Link a Telegram account");
    await screen.findByTestId("chat-code");
    await waitFor(() => {
      expect(document.activeElement?.textContent).toBe("Your code");
    });
  });

  it("a code can be hidden without saying it was sent; another can then be made", async () => {
    let lists = 0;
    render(
      <ChatAccounts
        api={api({
          listChatIdentities: () => {
            lists += 1;
            return Promise.resolve({ identities: [live(1, "@ben_tg")] });
          },
        })}
      />,
    );
    await screen.findByText("Telegram @ben_tg");
    click("Link a Telegram account");
    await screen.findByTestId("chat-code");
    expect(document.body.textContent).toContain(
      "hiding it does not cancel it: it works until it expires",
    );
    click("Hide this code");
    expect(document.body.textContent).not.toContain("does not cancel it");
    expect(screen.queryByTestId("chat-code")).toBeNull();
    expect(lists).toBe(1);
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Link a Telegram account" }).disabled,
    ).toBe(false);
  });

  it("a lost revoke whose reload fails does not claim the list shows the server", async () => {
    let down = false;
    let tries = 0;
    render(
      <ChatAccounts
        api={api({
          listChatIdentities: () =>
            down
              ? Promise.reject(new TypeError("network"))
              : Promise.resolve({ identities: [live(1, "@ben_tg")] }),
          revokeChatIdentity: () => {
            tries += 1;
            down = true;
            return Promise.reject(new TypeError("network"));
          },
        })}
      />,
    );
    await screen.findByText("Telegram @ben_tg");
    click("Revoke @ben_tg");
    click("Confirm: revoke @ben_tg");
    await screen.findByText(/Could not load your chat accounts/);
    expect(document.body.textContent).toContain("may or may not be revoked.");
    expect(document.body.textContent).not.toContain("Its state below");
    expect(tries).toBe(1);
  });

  it("the revoke question goes when the list cannot be loaded", async () => {
    let down = false;
    render(
      <ChatAccounts
        api={api({
          listChatIdentities: () =>
            down
              ? Promise.reject(new TypeError("network"))
              : Promise.resolve({ identities: [live(1, "@ben_tg")] }),
        })}
      />,
    );
    await screen.findByText("Telegram @ben_tg");
    click("Revoke @ben_tg");
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    down = true;
    click("Refresh the list");
    await screen.findByText(/Could not load your chat accounts/);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("an older list answered after a newer one is not shown", async () => {
    let n = 0;
    let releaseSlow: () => void = () => undefined;
    render(
      <ChatAccounts
        api={api({
          listChatIdentities: () => {
            n += 1;
            if (n === 2)
              return new Promise((resolve) => {
                releaseSlow = () => {
                  resolve({ identities: [live(1, "@old_answer")] });
                };
              });
            return Promise.resolve({ identities: [live(2, n === 1 ? "@first" : "@new_answer")] });
          },
        })}
      />,
    );
    await screen.findByText("Telegram @first");
    click("Refresh the list"); // slow
    click("Refresh the list"); // fast
    await screen.findByText("Telegram @new_answer");
    releaseSlow();
    await new Promise((r) => setTimeout(r, 0));
    expect(document.body.textContent).toContain("@new_answer");
    expect(document.body.textContent).not.toContain("@old_answer");
  });

  it("a revoke question does not come back after the list failed and loaded again", async () => {
    let down = false;
    render(
      <ChatAccounts
        api={api({
          listChatIdentities: () =>
            down
              ? Promise.reject(new TypeError("network"))
              : Promise.resolve({ identities: [live(1, "@ben_tg")] }),
        })}
      />,
    );
    await screen.findByText("Telegram @ben_tg");
    click("Revoke @ben_tg");
    down = true;
    click("Refresh the list");
    await screen.findByText(/Could not load your chat accounts/);
    down = false;
    click("Try again");
    await screen.findByText("Telegram @ben_tg");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});
