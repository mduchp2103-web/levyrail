// ADR-027 §2.1 and §2.4 item 1: the destination `events` contract gains `weekly_report`, for an
// `email` destination only; a list holds each event at most once, so at most four. The contract
// ships before the API stores the value (`planned` until C1's migration).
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
const ALL = ["anomaly_alert", "kill_switch_on", "verification_mismatch", "weekly_report"];

const request = (channel: Channel, events: unknown) => ({
  chat_enabled: false,
  chat_ceiling: null,
  destinations: [{ channel, destination: DEST[channel], events, enabled: true }],
});
const answer = (channel: Channel, events: unknown) => ({
  chat_enabled: false,
  chat_ceiling: null,
  destinations: [{ id: ID, channel, destination: DEST[channel], events, enabled: true }],
});
const okRequest = (channel: Channel, events: unknown) =>
  PutNotificationSettingsRequest.safeParse(request(channel, events)).success;
const okAnswer = (channel: Channel, events: unknown) =>
  NotificationSettings.safeParse(answer(channel, events)).success;

describe("weekly_report in a destination's events (ADR-027 §2.4 item 1)", () => {
  it("is accepted on an email destination, alone or with the other three", () => {
    for (const ok of [okRequest, okAnswer]) {
      expect(ok("email", ["weekly_report"])).toBe(true);
      expect(ok("email", ALL)).toBe(true);
    }
  });

  it("is refused on a telegram or slack destination, alone or with others", () => {
    for (const ok of [okRequest, okAnswer])
      for (const channel of ["telegram", "slack"] as const) {
        expect(ok(channel, ["weekly_report"]), channel).toBe(false);
        expect(ok(channel, ["anomaly_alert", "weekly_report"]), channel).toBe(false);
        expect(ok(channel, ALL.slice(0, 3)), channel).toBe(true);
      }
  });

  it("names the events member when it refuses the channel", () => {
    const r = PutNotificationSettingsRequest.safeParse(request("slack", ["weekly_report"]));
    expect(r.error?.issues.map((i) => i.path.join("."))).toEqual(["destinations.0.events"]);
  });

  it("allows at most the four events, each once, and at least one", () => {
    for (const ok of [okRequest, okAnswer]) {
      expect(ok("email", [...ALL, "weekly_report"])).toBe(false);
      expect(ok("email", ["weekly_report", "weekly_report"])).toBe(false);
      expect(ok("email", [])).toBe(false);
      expect(ok("email", ["weekly"])).toBe(false);
      expect(ok("email", ["approval_pending"])).toBe(false);
    }
  });
});
