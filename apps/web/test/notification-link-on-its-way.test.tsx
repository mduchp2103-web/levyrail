import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { NotificationSettings } from "../src/NotificationSettings.js";
import type { NotificationSettings as Settings, NotificationsApi } from "../src/notifications.js";

/**
 * Audit F16-19: the API answers `202` before it calls the mail provider, so the page says the link
 * is on its way, never that it was sent. Two orgs, each confirming its own address.
 */
afterEach(cleanup);

const settings = (org: "a" | "b"): Settings => ({
  chat_enabled: org === "b",
  chat_ceiling: null,
  destinations: [],
});

function fake(org: "a" | "b") {
  const checks: string[] = [];
  const api: NotificationsApi = {
    getNotificationSettings: () => Promise.resolve(settings(org)),
    putNotificationSettings: () => Promise.reject(new Error("not in this test")),
    createEmailCheck: (email) => {
      checks.push(email);
      return Promise.resolve({ expires_at: "2026-12-09T12:00:00Z" });
    },
  };
  return { api, checks };
}

it.each([
  ["a", "ops@a.example"],
  ["b", "ops@b.example"],
] as const)("org %s: the link is on its way, never 'sent'", async (org, address) => {
  const { api, checks } = fake(org);
  render(<NotificationSettings api={api} />);
  await screen.findByRole("button", { name: "Save" });
  fireEvent.change(screen.getByLabelText("Address"), { target: { value: address } });
  fireEvent.click(screen.getByRole("button", { name: "Send a confirmation link" }));
  const msg = await screen.findByText(new RegExp(`A link is on its way to ${address}`));
  expect(msg.textContent).toContain("If it does not arrive, send another.");
  expect(msg.textContent).not.toMatch(/\bsent\b/);
  expect(checks).toEqual([address]);
});
