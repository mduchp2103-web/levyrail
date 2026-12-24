import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ChatApi } from "../src/notifications.js";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { ChatAccounts } from "../src/ChatAccounts.js";
import { createChatApi, type ChatIdentity } from "../src/notifications.js";

afterEach(cleanup);

const ID = (n: number) => `00000000-0000-4000-8000-00000000000${String(n)}`;
const identity = (n: number, label: string, state: ChatIdentity["state"]): ChatIdentity => ({
  id: ID(n),
  provider: "telegram",
  destination_label: label,
  state,
  linked_at: "2026-12-08T10:00:00Z",
  revoked_at: state === "revoked" ? "2026-12-08T11:00:00Z" : null,
});
/** The identities of each person: the API answers the caller's own only. */
const PEOPLE = {
  anna: [identity(1, "@anna_tg", "pending"), identity(2, "@anna_old", "revoked")],
  ben: [identity(3, "@ben_tg", "live")],
};

function fake(person: keyof typeof PEOPLE) {
  let list = structuredClone(PEOPLE[person]);
  const calls: string[] = [];
  const api = {
    createChatLink: () => {
      calls.push("link");
      return Promise.resolve({ code: "7K3M9QX2RB", expires_at: "2026-12-08T10:10:00Z" });
    },
    listChatIdentities: () => Promise.resolve({ identities: structuredClone(list) }),
    confirmChatIdentity: (id: string) => {
      calls.push(`confirm ${id}`);
      list = list.map((i) => (i.id === id ? { ...i, state: "live" as const } : i));
      const found = list.find((i) => i.id === id);
      return found === undefined
        ? Promise.reject(new ApiProblem({ status: 404, code: "not_found" }))
        : Promise.resolve(found);
    },
    revokeChatIdentity: (id: string) => {
      calls.push(`revoke ${id}`);
      list = list.map((i) =>
        i.id === id ? { ...i, state: "revoked" as const, revoked_at: "2026-12-08T12:00:00Z" } : i,
      );
      const found = list.find((i) => i.id === id);
      return found === undefined
        ? Promise.reject(new ApiProblem({ status: 404, code: "not_found" }))
        : Promise.resolve(found);
    },
  };
  /** The bot redeems the code: a pending account appears in the list. */
  const redeem = () => {
    list = [identity(7, "@anna_new", "pending"), ...list];
  };
  return { api, calls, redeem };
}
const click = (name: string | RegExp) => {
  fireEvent.click(screen.getByRole("button", { name }));
};

describe("chat accounts (F2 §2, api-spec §4.15)", () => {
  it("shows the caller's own accounts only, the label as text", async () => {
    render(<ChatAccounts api={fake("anna").api} />);
    await screen.findByText("Telegram @anna_tg");
    expect(screen.getByText(/revoked 8 Dec 2026, 11:00 UTC/)).toBeTruthy();
    expect(document.body.textContent).not.toContain("@ben_tg");
    cleanup();
    render(<ChatAccounts api={fake("ben").api} />);
    await screen.findByText("Telegram @ben_tg");
    expect(document.body.textContent).not.toContain("@anna");
  });

  it("a label is never markup", async () => {
    const { api } = fake("anna");
    const evil = identity(5, "<img src=x onerror=alert(1)>", "live");
    render(
      <ChatAccounts
        api={{ ...api, listChatIdentities: () => Promise.resolve({ identities: [evil] }) }}
      />,
    );
    await screen.findByText("Telegram <img src=x onerror=alert(1)>");
    expect(document.querySelector("img")).toBeNull();
  });

  it("makes one code and says how to send it; the code leaves the page when done", async () => {
    const { api, calls } = fake("anna");
    render(<ChatAccounts api={api} />);
    await screen.findByText("Telegram @anna_tg");
    click("Link a Telegram account");
    expect((await screen.findByTestId("chat-code")).textContent).toBe("/start 7K3M9QX2RB");
    expect(document.body.textContent).toContain("open a private chat with the Levyrail bot");
    expect(screen.queryByRole("link")).toBeNull(); // no bot name: no link
    expect(calls).toEqual(["link"]);
    click("I have sent it");
    expect(document.body.textContent).not.toContain("7K3M9QX2RB");
    expect(window.localStorage.length + window.sessionStorage.length).toBe(0);
  });

  it("with the bot's name, links to the chat with the code", async () => {
    render(<ChatAccounts api={fake("anna").api} bot="LevyrailBot" />);
    await screen.findByText("Telegram @anna_tg");
    click("Link a Telegram account");
    await screen.findByTestId("chat-code");
    expect(document.body.textContent).toContain("open a private chat with @LevyrailBot");
    expect(screen.getByRole("link").getAttribute("href")).toBe(
      "https://t.me/LevyrailBot?start=7K3M9QX2RB",
    );
  });

  it("a bot name that is not a Telegram username is not used", async () => {
    render(<ChatAccounts api={fake("anna").api} bot="evil.example/x" />);
    await screen.findByText("Telegram @anna_tg");
    click("Link a Telegram account");
    await screen.findByTestId("chat-code");
    expect(screen.queryByRole("link")).toBeNull();
    expect(document.body.textContent).not.toContain("evil");
  });

  it.each([
    [new ApiProblem({ status: 409, code: "too_many_open_codes" }), "three codes open"],
    [new ApiProblem({ status: 503, code: "service_unavailable" }), "a code may have been made"],
    [new TypeError("network"), "a code may have been made"],
  ])("a code that did not come says so and is not asked again (%s)", async (err, text) => {
    const { api } = fake("anna");
    let tries = 0;
    render(
      <ChatAccounts
        api={{
          ...api,
          createChatLink: () => {
            tries += 1;
            return Promise.reject(err);
          },
        }}
      />,
    );
    await screen.findByText("Telegram @anna_tg");
    click("Link a Telegram account");
    expect((await screen.findByRole("alert")).textContent).toContain(text);
    expect(tries).toBe(1);
    expect(screen.queryByTestId("chat-code")).toBeNull();
  });

  it("a pending account goes live when its owner confirms it", async () => {
    const { api, calls } = fake("anna");
    render(<ChatAccounts api={api} />);
    await screen.findByText(/waiting for your confirmation/);
    click("Confirm @anna_tg is mine");
    await screen.findByText(/^linked/);
    expect(calls).toEqual([`confirm ${ID(1)}`]);
  });

  it.each([
    [new ApiProblem({ status: 409, code: "identity_conflict" }), "revoke yours first"],
    [new ApiProblem({ status: 404, code: "not_found" }), "no longer waiting"],
    [new TypeError("network"), "may or may not be confirmed"],
  ])("a confirmation that failed says what is known (%s)", async (err, text) => {
    const { api } = fake("anna");
    render(<ChatAccounts api={{ ...api, confirmChatIdentity: () => Promise.reject(err) }} />);
    await screen.findByText(/waiting for your confirmation/);
    click("Confirm @anna_tg is mine");
    expect((await screen.findByRole("alert")).textContent).toContain(text);
  });

  it("revoking asks first, away from the button, then sends one call", async () => {
    const { api, calls } = fake("ben");
    render(<ChatAccounts api={api} />);
    await screen.findByText("Telegram @ben_tg");
    click("Revoke @ben_tg");
    expect(calls).toEqual([]);
    click("Keep it");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    click("Revoke @ben_tg");
    click("Confirm: revoke @ben_tg");
    await screen.findByText(/revoked 8 Dec 2026, 12:00 UTC/);
    expect(calls).toEqual([`revoke ${ID(3)}`]);
  });

  it("a revoke whose answer is lost is not sent again; the list is reloaded", async () => {
    const real = fake("ben");
    render(
      <ChatAccounts
        api={{
          ...real.api,
          revokeChatIdentity: async (id) => {
            await real.api.revokeChatIdentity(id);
            throw new TypeError("network");
          },
        }}
      />,
    );
    await screen.findByText("Telegram @ben_tg");
    click("Revoke @ben_tg");
    click("Confirm: revoke @ben_tg");
    expect((await screen.findByRole("alert")).textContent).toContain("may or may not be revoked");
    await screen.findByText(/revoked 8 Dec 2026, 12:00 UTC/);
    expect(real.calls).toEqual([`revoke ${ID(3)}`]);
  });

  it("before linking is wired (404), says it is not available yet", async () => {
    const { api } = fake("anna");
    render(
      <ChatAccounts
        api={{
          ...api,
          listChatIdentities: () =>
            Promise.reject(new ApiProblem({ status: 404, code: "not_found" })),
        }}
      />,
    );
    await screen.findByText("Linking a chat account is not available yet.");
    expect(screen.queryByRole("button", { name: "Link a Telegram account" })).toBeNull();
  });

  it("a list that failed to load offers to try again", async () => {
    const { api } = fake("ben");
    let fail = true;
    render(
      <ChatAccounts
        api={{
          ...api,
          listChatIdentities: () =>
            fail ? Promise.reject(new TypeError("network")) : api.listChatIdentities(),
        }}
      />,
    );
    await screen.findByText(/Could not load your chat accounts/);
    fail = false;
    click("Try again");
    await screen.findByText("Telegram @ben_tg");
  });

  it("the requests go to the documented paths with the documented bodies", async () => {
    const seen: [string, string, unknown][] = [];
    const api = createChatApi({
      request: <T,>(method: string, path: string, body?: unknown) => {
        seen.push([method, path, body]);
        return Promise.resolve({} as T);
      },
      resetScope: () => undefined,
    });
    await api.createChatLink();
    await api.listChatIdentities();
    await api.confirmChatIdentity(ID(1));
    await api.revokeChatIdentity(ID(1));
    expect(seen).toEqual([
      ["POST", "/v1/chat/links", { provider: "telegram" }],
      ["GET", "/v1/chat/identities", undefined],
      ["POST", `/v1/chat/identities/${ID(1)}/confirm`, undefined],
      ["DELETE", `/v1/chat/identities/${ID(1)}`, undefined],
    ]);
  });

  it("a code on screen stays there: no other code can be asked while it is shown", async () => {
    const { api, calls } = fake("anna");
    render(<ChatAccounts api={api} />);
    await screen.findByText("Telegram @anna_tg");
    click("Link a Telegram account");
    await screen.findByTestId("chat-code");
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Link a Telegram account" }).disabled,
    ).toBe(true);
    expect(calls).toEqual(["link"]);
  });

  it("a code is shown even when the list cannot be loaded", async () => {
    const { api } = fake("anna");
    let calls = 0;
    const flaky: ChatApi = {
      ...api,
      listChatIdentities: () => {
        calls += 1;
        return calls === 1 ? api.listChatIdentities() : Promise.reject(new TypeError("network"));
      },
    };
    render(<ChatAccounts api={flaky} />);
    await screen.findByText("Telegram @anna_tg");
    click("Link a Telegram account");
    expect((await screen.findByTestId("chat-code")).textContent).toBe("/start 7K3M9QX2RB");
    click("Refresh the list");
    await screen.findByText(/Could not load your chat accounts/);
    expect(screen.getByTestId("chat-code").textContent).toBe("/start 7K3M9QX2RB");
  });

  it("after the code is sent, the new pending account shows with a warning", async () => {
    const { api, redeem } = fake("ben");
    render(<ChatAccounts api={api} />);
    await screen.findByText("Telegram @ben_tg");
    expect(document.body.textContent).not.toContain("Confirm an account only if");
    click("Link a Telegram account");
    await screen.findByTestId("chat-code");
    redeem();
    click("I have sent it");
    await screen.findByText("Telegram @anna_new");
    expect(document.body.textContent).toContain(
      "Confirm an account only if you sent the code from it yourself, just now.",
    );
    expect(document.body.textContent).toContain("if you do not recognise the account, revoke it");
  });

  it("does not claim every request can be decided in the chat", async () => {
    render(<ChatAccounts api={fake("anna").api} />);
    await screen.findByText("Telegram @anna_tg");
    expect(document.body.textContent).toContain(
      "Some kinds of request can be approved or rejected in the chat; the others open in the dashboard.",
    );
  });

  it("a lost confirm whose reload fails does not claim the list shows the server", async () => {
    const { api } = fake("anna");
    let down = false;
    let tries = 0;
    render(
      <ChatAccounts
        api={{
          ...api,
          listChatIdentities: () =>
            down ? Promise.reject(new TypeError("network")) : api.listChatIdentities(),
          confirmChatIdentity: () => {
            tries += 1;
            down = true;
            return Promise.reject(new TypeError("network"));
          },
        }}
      />,
    );
    await screen.findByText(/waiting for your confirmation/);
    click("Confirm @anna_tg is mine");
    await screen.findByText(/Could not load your chat accounts/);
    expect(document.body.textContent).toContain("may or may not be confirmed.");
    expect(document.body.textContent).not.toContain("Its state below");
    expect(tries).toBe(1);
  });

  it("a double click confirms once", async () => {
    const { api, calls } = fake("anna");
    render(<ChatAccounts api={api} />);
    await screen.findByText(/waiting for your confirmation/);
    const button = screen.getByRole("button", { name: "Confirm @anna_tg is mine" });
    fireEvent.click(button);
    fireEvent.click(button);
    await screen.findByText(/^linked/);
    expect(calls).toEqual([`confirm ${ID(1)}`]);
  });

  it("the revoke question is not on the Revoke button, and a pending account is not said to approve", async () => {
    render(<ChatAccounts api={fake("anna").api} />);
    await screen.findByText(/waiting for your confirmation/);
    click("Revoke @anna_tg");
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.contains(screen.getByRole("button", { name: "Revoke @anna_tg" }))).toBe(false);
    expect(dialog.textContent).toContain("It will not be linked.");
    expect(dialog.textContent).not.toContain("can no longer approve");
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Confirm @anna_tg is mine" }).disabled,
    ).toBe(true);
  });

  it("a code that is not a documented code gets no link", async () => {
    const { api } = fake("anna");
    render(
      <ChatAccounts
        api={{
          ...api,
          createChatLink: () =>
            Promise.resolve({ code: "x&y=1", expires_at: "2026-12-08T10:10:00Z" }),
        }}
        bot="LevyrailBot"
      />,
    );
    await screen.findByText("Telegram @anna_tg");
    click("Link a Telegram account");
    await screen.findByTestId("chat-code");
    expect(screen.queryByRole("link")).toBeNull();
  });
});
