import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { NotificationSettings } from "../src/NotificationSettings.js";
import type {
  ChatApi,
  NotificationSettings as Settings,
  NotificationsApi,
} from "../src/notifications.js";

afterEach(cleanup);

const ID = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
const ORG_A: Settings = {
  chat_enabled: false,
  chat_ceiling: null,
  destinations: [
    {
      id: ID(1),
      channel: "email",
      destination: "ops@a.example",
      events: ["kill_switch_on"],
      enabled: true,
    },
  ],
};
const ORG_B: Settings = { chat_enabled: true, chat_ceiling: null, destinations: [] };

function api(settings: Settings, change: Partial<NotificationsApi> = {}): NotificationsApi {
  return {
    getNotificationSettings: () => Promise.resolve(structuredClone(settings)),
    putNotificationSettings: () => Promise.reject(new Error("not in this test")),
    createEmailCheck: () => Promise.reject(new Error("not in this test")),
    ...change,
  };
}
const chat: ChatApi = {
  createChatLink: () => Promise.reject(new Error("not in this test")),
  listChatIdentities: () =>
    Promise.resolve({
      identities: [
        {
          id: ID(9),
          provider: "telegram",
          destination_label: "@anna_tg",
          state: "live",
          linked_at: "2026-12-08T10:00:00Z",
          revoked_at: null,
        },
      ],
    }),
  confirmChatIdentity: () => Promise.reject(new Error("not in this test")),
  revokeChatIdentity: () => Promise.reject(new Error("not in this test")),
};
const loaded = () => screen.findByRole("button", { name: "Save" });
const save = () => {
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
};

describe("notification settings: states and limits", () => {
  it("a lost save whose reload fails does not claim the page shows the server", async () => {
    let down = false;
    const base = api(ORG_A);
    render(
      <NotificationSettings
        api={{
          ...base,
          getNotificationSettings: () =>
            down ? Promise.reject(new TypeError("network")) : base.getNotificationSettings(),
          putNotificationSettings: () => {
            down = true;
            return Promise.reject(new TypeError("network"));
          },
        }}
      />,
    );
    await loaded();
    save();
    await screen.findByText(/Could not load the notification settings/);
    expect(document.body.textContent).toContain("may or may not be saved.");
    expect(document.body.textContent).not.toContain("The page now shows what the server has");
    down = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await loaded();
    expect(document.body.textContent).toContain("The page now shows what the server has");
  });

  it("at 20 destinations no more can be added; at 19 one can", async () => {
    const many: Settings = {
      ...ORG_A,
      destinations: Array.from({ length: 20 }, (_, i) => ({
        id: ID(i + 10),
        channel: "email" as const,
        destination: `p${String(i)}@a.example`,
        events: ["kill_switch_on" as const],
        enabled: true,
      })),
    };
    render(<NotificationSettings api={api(many)} />);
    await loaded();
    fireEvent.change(screen.getByLabelText("Address"), {
      target: { value: "one-more@a.example" },
    });
    const add = () => screen.getByRole<HTMLButtonElement>("button", { name: "Add as destination" });
    expect(add().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Remove p0@a.example" }));
    expect(add().disabled).toBe(false);
  });

  it("after Discard the focus is on the page title, not lost", async () => {
    render(<NotificationSettings api={api(ORG_A)} />);
    await loaded();
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await loaded();
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
    });
  });

  it("the settings group has a name", async () => {
    render(<NotificationSettings api={api(ORG_A)} />);
    await loaded();
    expect(screen.getByRole("group", { name: "Notification settings" })).toBeTruthy();
  });

  it("a refused save also names an invalid address as a cause", async () => {
    render(
      <NotificationSettings
        api={api(ORG_A, {
          putNotificationSettings: () =>
            Promise.reject(new ApiProblem({ status: 400, code: "validation_failed" })),
        })}
      />,
    );
    await loaded();
    save();
    expect((await screen.findByRole("alert")).textContent).toContain("be a valid address");
  });

  it("shows the chat accounts it is given under the settings, and nothing of another org", async () => {
    render(<NotificationSettings api={api(ORG_A)} chat={chat} />);
    await screen.findByText("Telegram @anna_tg");
    expect(screen.getByText("E-mail ops@a.example")).toBeTruthy();
    cleanup();
    const chatB: ChatApi = {
      ...chat,
      listChatIdentities: () => Promise.resolve({ identities: [] }),
    };
    render(<NotificationSettings api={api(ORG_B)} chat={chatB} />);
    await screen.findByText("No chat accounts linked.");
    expect(document.body.textContent).not.toContain("ops@a.example");
    expect(document.body.textContent).not.toContain("@anna_tg");
  });

  it("without chat accounts given, the section is not shown", async () => {
    render(<NotificationSettings api={api(ORG_B)} />);
    await loaded();
    expect(screen.queryByText("Your chat accounts")).toBeNull();
  });
});
