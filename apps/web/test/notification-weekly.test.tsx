import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem } from "../src/api.js";
import { NotificationSettings } from "../src/NotificationSettings.js";
import {
  type AlertEvent,
  type Destination,
  type NotificationSettings as Settings,
  type NotificationSettingsInput,
  type NotificationsApi,
  toggleEvent,
  WEEKLY_REPORT,
  WEEKLY_WORDS,
  weeklyAsSaved,
} from "../src/notifications.js";

/**
 * The weekly report toggle (ADR-027 AC-S1, AC-S2): on `email` destinations only, off for a new
 * one, saved with the settings `PUT`, never an empty list, and back to its saved value after a
 * `400` or a `403`. Behind `VITE_WEEKLY_REPORT`. Two orgs: A on e-mail, B on a Telegram chat.
 */
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

const ID = (n: number) => `00000000-0000-4000-8000-00000000000${String(n)}`;
const ORGS: Record<"a" | "b", Settings> = {
  a: {
    chat_enabled: false,
    chat_ceiling: null,
    destinations: [
      {
        id: ID(1),
        channel: "email",
        destination: "ops@a.example",
        events: ["kill_switch_on", WEEKLY_REPORT],
        enabled: true,
      },
      {
        id: ID(2),
        channel: "email",
        destination: "boss@a.example",
        events: ["anomaly_alert"],
        enabled: true,
      },
    ],
  },
  b: {
    chat_enabled: true,
    chat_ceiling: null,
    destinations: [
      {
        id: ID(3),
        channel: "telegram",
        destination: "555",
        events: ["anomaly_alert"],
        enabled: true,
      },
    ],
  },
};

function fake(org: "a" | "b", refuse?: ApiProblem) {
  let settings = structuredClone(ORGS[org]);
  const puts: NotificationSettingsInput[] = [];
  const api: NotificationsApi = {
    getNotificationSettings: () => Promise.resolve(structuredClone(settings)),
    putNotificationSettings: (body) => {
      puts.push(structuredClone(body));
      if (refuse !== undefined) return Promise.reject(refuse);
      settings = { ...body, destinations: body.destinations.map((d, i) => ({ id: ID(i), ...d })) };
      return Promise.resolve(structuredClone(settings));
    },
    createEmailCheck: () => Promise.resolve({ expires_at: "2026-12-21T12:00:00Z" }),
  };
  return { api, puts };
}

const loaded = () => screen.findByRole("button", { name: "Save" });
const save = () => {
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
};
const box = (label: string) => screen.getByLabelText<HTMLInputElement>(label);
const eventsOf = (body: NotificationSettingsInput | undefined, to: string) =>
  body?.destinations.find((d) => d.destination === to)?.events;

describe("the order of a destination's events", () => {
  it("alerts in the page's order, then the weekly report, then values the page does not know", () => {
    const later = "budget_alert" as AlertEvent;
    expect(toggleEvent([later, WEEKLY_REPORT], "kill_switch_on", true)).toEqual([
      "kill_switch_on",
      WEEKLY_REPORT,
      later,
    ]);
    expect(toggleEvent(["anomaly_alert", later], "anomaly_alert", false)).toEqual([later]);
  });

  it("after a refusal, only the weekly report goes back to its saved value", () => {
    const saved = ORGS.a.destinations;
    const d = (destination: string, events: AlertEvent[]): Destination => ({
      channel: "email",
      destination,
      events,
      enabled: true,
    });
    const draft = [
      d("ops@a.example", ["anomaly_alert"]),
      d("boss@a.example", ["anomaly_alert", WEEKLY_REPORT]),
      d("new@a.example", [WEEKLY_REPORT]),
    ];
    expect(weeklyAsSaved(draft, saved).map((d) => d.events)).toEqual([
      ["anomaly_alert", WEEKLY_REPORT],
      ["anomaly_alert"],
      [],
    ]);
  });
});

describe("flag off: nothing offered, nothing lost", () => {
  it("shows no weekly control, and an alert edit keeps the weekly report the server holds", async () => {
    const { api, puts } = fake("a");
    render(<NotificationSettings api={api} />);
    await loaded();
    expect(screen.queryByText("Weekly report")).toBe(null);
    expect(screen.queryByLabelText("Weekly report to ops@a.example")).toBe(null);
    fireEvent.click(box("Unusual activity to ops@a.example"));
    save();
    await screen.findByText("Saved.");
    expect(eventsOf(puts[0], "ops@a.example")).toEqual([
      "anomaly_alert",
      "kill_switch_on",
      WEEKLY_REPORT,
    ]);
  });
});

describe("flag on (AC-S1, AC-S2)", () => {
  const on = () => {
    vi.stubEnv("VITE_WEEKLY_REPORT", "1");
  };

  it("offers the toggle on e-mail destinations with its line, its saved value checked", async () => {
    on();
    render(<NotificationSettings api={fake("a").api} />);
    await loaded();
    expect(document.body.textContent).toContain(WEEKLY_WORDS);
    expect(box("Weekly report to ops@a.example").checked).toBe(true);
    expect(box("Weekly report to boss@a.example").checked).toBe(false);
  });

  it("does not offer it on a chat destination (org B)", async () => {
    on();
    render(<NotificationSettings api={fake("b").api} />);
    await loaded();
    expect(screen.queryByLabelText("Weekly report to 555")).toBe(null);
    expect(document.body.textContent).toContain("Not offered on chat");
  });

  it("is off for a new e-mail destination", async () => {
    on();
    render(<NotificationSettings api={fake("a").api} />);
    await loaded();
    fireEvent.change(screen.getByLabelText("Address"), {
      target: { value: "new@a.example" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add as destination" }));
    expect(box("Weekly report to new@a.example").checked).toBe(false);
  });

  it("is saved with the settings PUT, on that destination only", async () => {
    on();
    const { api, puts } = fake("a");
    render(<NotificationSettings api={api} />);
    await loaded();
    fireEvent.click(box("Weekly report to boss@a.example"));
    save();
    await screen.findByText("Saved.");
    expect(eventsOf(puts[0], "boss@a.example")).toEqual(["anomaly_alert", WEEKLY_REPORT]);
    expect(eventsOf(puts[0], "ops@a.example")).toEqual(["kill_switch_on", WEEKLY_REPORT]);
  });

  it("turning off the only event asks what to do and never sends an empty list", async () => {
    on();
    const { api, puts } = fake("a");
    render(<NotificationSettings api={api} />);
    await loaded();
    fireEvent.click(box("Kill switch turned on to ops@a.example"));
    fireEvent.click(box("Weekly report to ops@a.example"));
    save();
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Each destination needs at least one alert or report. Keep one on it; to stop all messages to it, turn its On switch off, or remove it.",
    );
    expect(puts).toEqual([]);
  });

  it.each([
    [400, "validation_failed"],
    [403, "insufficient_role"],
  ])("a %i refusal is shown and the toggle returns to its saved value", async (status, code) => {
    on();
    const { api, puts } = fake("a", new ApiProblem({ status, code }));
    render(<NotificationSettings api={api} />);
    await loaded();
    fireEvent.click(box("Weekly report to boss@a.example"));
    fireEvent.click(box("Weekly report to ops@a.example"));
    fireEvent.click(box("Unusual activity to ops@a.example"));
    save();
    await screen.findByRole("alert");
    expect(puts).toHaveLength(1);
    await waitFor(() => {
      expect(box("Weekly report to boss@a.example").checked).toBe(false);
    });
    expect(box("Weekly report to ops@a.example").checked).toBe(true);
    // The other edit stays on the page.
    expect(box("Unusual activity to ops@a.example").checked).toBe(true);
    if (code === "insufficient_role")
      expect(screen.getByRole("alert").textContent).toContain("insufficient_role");
  });
});
