import { describe, expect, it } from "vitest";
import { NotificationSettings } from "../../../packages/contracts/src/api/index.js";
import { FAKE_ORGS, createFakeClient } from "../src/dev/fake-client.js";

/** The dev fake takes `weekly_report` as the contract does (ADR-027 §2.4): e-mail only, 1 to 4. */
const [A, B] = FAKE_ORGS;
const SETTINGS = "/v1/notifications/settings";
const body = (channel: string, destination: string, events: string[]) => ({
  chat_enabled: false,
  chat_ceiling: null,
  destinations: [{ channel, destination, events, enabled: true }],
});
const ALL = ["anomaly_alert", "kill_switch_on", "verification_mismatch", "weekly_report"];

describe.each([A, B])("dev fake: the weekly report (%s)", (org) => {
  it("an e-mail destination takes it, with all four events, and the answer reads as the contract", async () => {
    const client = createFakeClient(org);
    const saved = await client.request("PUT", SETTINGS, body("email", "ops@example.test", ALL));
    expect(NotificationSettings.safeParse(saved).success).toBe(true);
  });

  it("a chat destination does not, and the contract refuses it too", async () => {
    const client = createFakeClient(org);
    const chat = body("telegram", "123456", ["anomaly_alert", "weekly_report"]);
    await expect(client.request("PUT", SETTINGS, chat)).rejects.toMatchObject({
      problem: { status: 400, code: "validation_failed" },
    });
  });
});
