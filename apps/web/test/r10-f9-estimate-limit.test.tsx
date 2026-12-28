// R10-F9 (C12, round 3, row 22): the chat limit read as a cap on the money moved. It checks the
// estimate the agent declares (a recorded maintainer decision), so the group is named for that:
// "Estimated cost limit for chat". The field and the sentence under it are unchanged. Two
// workspaces, each with its own limit.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { NotificationSettings } from "../src/NotificationSettings.js";
import type { NotificationsApi, NotificationSettings as Settings } from "../src/notifications.js";

afterEach(cleanup);

function apiOf(settings: Settings): NotificationsApi {
  return {
    getNotificationSettings: () => Promise.resolve(settings),
    putNotificationSettings: () => Promise.reject(new Error("not used")),
    createEmailCheck: () => Promise.reject(new Error("not used")),
  };
}

describe.each([
  ["a", { amount_micros: "12500000", currency: "EUR" }, "12.50"],
  ["b", { amount_micros: "40000000", currency: "USD" }, "40.00"],
])("Notifications (workspace %s)", (_org, ceiling, shown) => {
  it("names the limit for what it checks: the estimate, for chat", async () => {
    render(
      <NotificationSettings
        api={apiOf({ chat_enabled: true, chat_ceiling: ceiling, destinations: [] })}
      />,
    );
    const group = await screen.findByRole("group", { name: "Estimated cost limit for chat" });
    expect(group.querySelector("input")?.value).toBe(shown);
    expect(group.textContent).toContain(
      "The limit checks the estimate the agent declares, not the money actually moved",
    );
    expect(screen.queryByRole("group", { name: "Chat limit" })).toBeNull();
  });
});
