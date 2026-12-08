import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { NotificationSettings } from "../src/NotificationSettings.js";
import type {
  ChatApi,
  ChatIdentity,
  NotificationSettings as Settings,
  NotificationSettingsInput,
  NotificationsApi,
} from "../src/notifications.js";

afterEach(cleanup);

const ID = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
const identity = (
  n: number,
  label: string,
  state: ChatIdentity["state"],
  destination: string | undefined,
  provider: ChatIdentity["provider"] = "telegram",
): ChatIdentity => ({
  id: ID(n),
  provider,
  destination_label: label,
  ...(destination === undefined ? {} : { destination }),
  state,
  linked_at: "2026-12-08T10:00:00Z",
  revoked_at: state === "revoked" ? "2026-12-08T11:00:00Z" : null,
});

/** Two orgs, each with its own settings and its own person's chat accounts (hard rule 2). */
const ORGS: Record<"a" | "b", { settings: Settings; chats: ChatIdentity[] }> = {
  a: {
    settings: {
      chat_enabled: false,
      chat_ceiling: null,
      destinations: [
        // A teammate's chat: not among the caller's identities, kept as it is.
        {
          id: ID(90),
          channel: "telegram",
          destination: "555",
          events: ["kill_switch_on"],
          enabled: true,
        },
      ],
    },
    chats: [
      identity(1, "@ana_tg", "live", "4201"),
      identity(2, "@ana_pending", "pending", "4202"),
      identity(3, "@ana_old", "revoked", "4203"),
      identity(4, "@ana_legacy", "live", undefined), // a server that predates `destination`
      identity(5, "ana-slack", "live", "C0123", "slack"),
    ],
  },
  b: {
    settings: {
      chat_enabled: true,
      chat_ceiling: null,
      destinations: [
        {
          id: ID(91),
          channel: "telegram",
          destination: "7701",
          events: ["anomaly_alert"],
          enabled: true,
        },
      ],
    },
    chats: [identity(11, "@bo_tg", "live", "7701")],
  },
};

function fake(org: "a" | "b") {
  let settings = structuredClone(ORGS[org].settings);
  let chats = structuredClone(ORGS[org].chats);
  const puts: NotificationSettingsInput[] = [];
  const api: NotificationsApi = {
    getNotificationSettings: () => Promise.resolve(structuredClone(settings)),
    putNotificationSettings: (body) => {
      puts.push(structuredClone(body));
      settings = { ...body, destinations: body.destinations.map((d, i) => ({ id: ID(i), ...d })) };
      return Promise.resolve(structuredClone(settings));
    },
    createEmailCheck: () => Promise.reject(new Error("unused")),
  };
  const chat: ChatApi = {
    createChatLink: () => Promise.reject(new Error("unused")),
    listChatIdentities: () => Promise.resolve({ identities: structuredClone(chats) }),
    confirmChatIdentity: (id) => {
      chats = chats.map((i) => (i.id === id ? { ...i, state: "live" as const } : i));
      const found = chats.find((i) => i.id === id);
      return found === undefined ? Promise.reject(new Error("gone")) : Promise.resolve(found);
    },
    revokeChatIdentity: () => Promise.reject(new Error("unused")),
  };
  return { api, chat, puts };
}

const addForm = () => screen.findByRole("group", { name: "Add a Telegram chat" });

describe("a linked Telegram chat as an alert destination (api-spec §4.15)", () => {
  it("offers only the caller's live Telegram chats that have a chat id, and adds one with every alert", async () => {
    const { api, chat, puts } = fake("a");
    render(<NotificationSettings api={api} chat={chat} />);
    const form = await addForm();
    const options = await waitFor(() => {
      const o = within(form).getAllByRole("option");
      expect(o.length).toBeGreaterThan(0);
      return o;
    });
    expect(options.map((o) => o.textContent)).toEqual(["@ana_tg"]);
    fireEvent.click(within(form).getByRole("button", { name: "Add this chat" }));
    expect(screen.getByText("Telegram chat @ana_tg (chat 4201)")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Added @ana_tg. Save to keep it.");
    // Added once: the chat is no longer offered.
    expect(within(form).queryByRole("option")).toBeNull();
    expect(form.textContent).toContain("Your linked Telegram chats are destinations already.");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved.");
    expect(puts).toHaveLength(1);
    expect(puts[0]?.destinations).toEqual([
      { channel: "telegram", destination: "555", events: ["kill_switch_on"], enabled: true },
      {
        channel: "telegram",
        destination: "4201",
        events: ["anomaly_alert", "kill_switch_on", "verification_mismatch"],
        enabled: true,
      },
    ]);
    // A teammate's chat is shown as stored and untouched.
    expect(screen.getByText("Telegram chat 555")).toBeTruthy();
  });

  it("each org sees its own chats: a chat that is already a destination is named, not offered", async () => {
    const { api, chat } = fake("b");
    render(<NotificationSettings api={api} chat={chat} />);
    await screen.findByText("Telegram chat @bo_tg (chat 7701)");
    const form = await addForm();
    expect(within(form).queryByRole("option")).toBeNull();
    expect(document.body.textContent).not.toContain("ana");
    expect(document.body.textContent).not.toContain("4201");
  });

  it("a chat confirmed below becomes available to add without reloading the page", async () => {
    const { api, chat } = fake("a");
    render(<NotificationSettings api={api} chat={chat} />);
    const form = await addForm();
    await waitFor(() => {
      expect(within(form).getAllByRole("option")).toHaveLength(1);
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm @ana_pending is mine" }));
    await waitFor(() => {
      expect(
        within(form)
          .getAllByRole("option")
          .map((o) => o.textContent),
      ).toEqual(["@ana_tg", "@ana_pending"]);
    });
  });

  it("without chat accounts on the page, no Telegram chat is offered", async () => {
    const { api } = fake("a");
    render(<NotificationSettings api={api} />);
    await screen.findByRole("button", { name: "Save" });
    expect(screen.queryByRole("group", { name: "Add a Telegram chat" })).toBeNull();
    expect(screen.getByText("Telegram chat 555")).toBeTruthy();
  });
});
