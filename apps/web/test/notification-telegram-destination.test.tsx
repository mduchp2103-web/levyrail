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

function fake(
  org: "a" | "b",
  over: { settings?: Settings; chats?: ChatIdentity[]; chat?: Partial<ChatApi> } = {},
) {
  let settings = structuredClone(over.settings ?? ORGS[org].settings);
  let chats = structuredClone(over.chats ?? ORGS[org].chats);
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
    revokeChatIdentity: (id) => {
      chats = chats.map((i) =>
        i.id === id ? { ...i, state: "revoked" as const, revoked_at: "2026-12-08T12:00:00Z" } : i,
      );
      const found = chats.find((i) => i.id === id);
      return found === undefined ? Promise.reject(new Error("gone")) : Promise.resolve(found);
    },
    ...over.chat,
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

  // This fake confirms a second live Telegram account, which the API refuses (409
  // identity_conflict, one per person and provider): the page does not rely on there being one.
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

  it("after adding, the focus goes to the alerts heading and the row's controls are named by the handle", async () => {
    const { api, chat } = fake("a");
    render(<NotificationSettings api={api} chat={chat} />);
    const form = await addForm();
    fireEvent.click(await within(form).findByRole("button", { name: "Add this chat" }));
    await waitFor(() => {
      expect(document.activeElement?.textContent).toBe("Where alerts go");
    });
    expect(within(form).getByRole("status").textContent).toBe("Added @ana_tg. Save to keep it.");
    expect(screen.getByRole("button", { name: "Remove @ana_tg" })).toBeTruthy();
    expect(screen.getByLabelText("Alerts on for @ana_tg")).toBeTruthy();
    expect(screen.getByLabelText("Unusual activity to @ana_tg")).toBeTruthy();
    // A teammate's chat keeps the stored id as its name.
    expect(screen.getByRole("button", { name: "Remove 555" })).toBeTruthy();
  });

  it("a chat revoked after it was added is marked, and the 'Added' note goes", async () => {
    const { api, chat } = fake("a");
    render(<NotificationSettings api={api} chat={chat} />);
    const form = await addForm();
    fireEvent.click(await within(form).findByRole("button", { name: "Add this chat" }));
    fireEvent.click(screen.getByRole("button", { name: "Revoke @ana_tg" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm: revoke @ana_tg" }));
    await screen.findByText("Telegram chat @ana_tg (chat 4201, revoked: remove it before saving)");
    expect(document.body.textContent).not.toContain("Added @ana_tg");
  });

  it("says why no chat is offered: list not loaded, an account the server cannot offer yet, none linked", async () => {
    let fail = fake("a", {
      chat: { listChatIdentities: () => Promise.reject(new TypeError("net")) },
    });
    render(<NotificationSettings api={fail.api} chat={fail.chat} />);
    let form = await addForm();
    await within(form).findByText('No chat can be added now: see "Your chat accounts" below.');
    expect(form.textContent).not.toContain("No linked Telegram account");
    cleanup();

    let never = fake("a", { chat: { listChatIdentities: () => new Promise(() => undefined) } });
    render(<NotificationSettings api={never.api} chat={never.chat} />);
    form = await addForm();
    expect(form.textContent).not.toContain("No linked Telegram account");
    cleanup();

    fail = fake("a", { chats: [identity(4, "@ana_legacy", "live", undefined)] });
    render(<NotificationSettings api={fail.api} chat={fail.chat} />);
    form = await addForm();
    await within(form).findByText("Your linked Telegram account cannot be added from here yet.");
    cleanup();

    never = fake("a", { chats: [identity(2, "@ana_pending", "pending", "4202")] });
    render(<NotificationSettings api={never.api} chat={never.chat} />);
    form = await addForm();
    await within(form).findByText(/No linked Telegram account to add/);
  });

  it("at 20 destinations the chat cannot be added, and the page says why", async () => {
    const full: Settings = {
      chat_enabled: false,
      chat_ceiling: null,
      destinations: Array.from({ length: 20 }, (_, i) => ({
        id: ID(i),
        channel: "email" as const,
        destination: `p${String(i)}@a.example`,
        events: ["kill_switch_on" as const],
        enabled: true,
      })),
    };
    const { api, chat } = fake("a", { settings: full });
    render(<NotificationSettings api={api} chat={chat} />);
    const form = await addForm();
    const add = await within(form).findByRole<HTMLButtonElement>("button", {
      name: "Add this chat",
    });
    expect(add.disabled).toBe(true);
    expect(form.textContent).toContain("At most 20 destinations.");
  });

  it("the 'Added' note goes once the draft moves on: remove, discard or save", async () => {
    const { api, chat } = fake("a");
    render(<NotificationSettings api={api} chat={chat} />);
    const added = "Added @ana_tg. Save to keep it.";
    const add = async () => {
      const form = await addForm();
      fireEvent.click(await within(form).findByRole("button", { name: "Add this chat" }));
      await screen.findByText(added);
    };
    await add();
    fireEvent.click(screen.getByRole("button", { name: "Remove @ana_tg" }));
    expect(screen.queryByText(added)).toBeNull();
    await add();
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => {
      expect(screen.queryByText(added)).toBeNull();
    });
    await add();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved.");
    expect(screen.queryByText(added)).toBeNull();
  });
});
