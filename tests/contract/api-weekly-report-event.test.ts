// ADR-027 §2.1 and §2.4 item 1: an answer's destination `events` may hold `weekly_report`, for an
// `email` destination only, with each event at most once (so at most four). The request does not
// send it yet: it accepts the value when the database does (C1's migration, C2's route), so no
// client meets a value it cannot read and no request reaches a database that refuses it.
import {
  NotificationSettings,
  PutNotificationSettingsRequest,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ID = "01900000-0000-7000-8000-000000000000";
const DEST = {
  telegram: "-1001234567890",
  slack: "C0123456789",
  email: "ops@example.com",
} as const;
type Channel = keyof typeof DEST;
const THREE = ["anomaly_alert", "kill_switch_on", "verification_mismatch"];
const ALL = [...THREE, "weekly_report"];

const settings = (channel: Channel, events: unknown, id?: string) => ({
  chat_enabled: false,
  chat_ceiling: null,
  destinations: [
    {
      ...(id === undefined ? {} : { id }),
      channel,
      destination: DEST[channel],
      events,
      enabled: true,
    },
  ],
});
const okAnswer = (channel: Channel, events: unknown) =>
  NotificationSettings.safeParse(settings(channel, events, ID)).success;
const okRequest = (channel: Channel, events: unknown) =>
  PutNotificationSettingsRequest.safeParse(settings(channel, events)).success;

describe("weekly_report in an answer's destination events (ADR-027 §2.4 item 1)", () => {
  it("is read on an email destination, alone or with the other three", () => {
    expect(okAnswer("email", ["weekly_report"])).toBe(true);
    expect(okAnswer("email", ALL)).toBe(true);
  });

  it("is refused on a telegram or slack destination, naming the events member", () => {
    for (const channel of ["telegram", "slack"] as const) {
      expect(okAnswer(channel, ["weekly_report"]), channel).toBe(false);
      expect(okAnswer(channel, ["anomaly_alert", "weekly_report"]), channel).toBe(false);
      expect(okAnswer(channel, THREE), channel).toBe(true);
    }
    const r = NotificationSettings.safeParse(settings("slack", ["weekly_report"], ID));
    expect(r.error?.issues.map((i) => i.path.join("."))).toEqual(["destinations.0.events"]);
  });

  it("holds at most the four events, each once, and at least one", () => {
    expect(okAnswer("email", [...ALL, "weekly_report"])).toBe(false);
    expect(okAnswer("email", ["weekly_report", "weekly_report"])).toBe(false);
    expect(okAnswer("email", [])).toBe(false);
    expect(okAnswer("email", ["weekly"])).toBe(false);
    expect(okAnswer("email", ["approval_pending"])).toBe(false);
  });
});

describe("the request does not send weekly_report yet (ADR-027 §2.4, deploy order)", () => {
  it("refuses it on every channel and keeps the three events of today, at most three", () => {
    for (const channel of ["telegram", "slack", "email"] as const)
      expect(okRequest(channel, ["weekly_report"]), channel).toBe(false);
    expect(okRequest("email", THREE)).toBe(true);
    expect(okRequest("email", ALL)).toBe(false);
  });
});
