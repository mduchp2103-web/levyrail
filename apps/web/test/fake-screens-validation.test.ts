import { describe, expect, it } from "vitest";
import { FAKE_ORGS, createFakeClient } from "../src/dev/fake-client.js";

/** The dev fake refuses what the real API refuses, with a 400 and never a thrown TypeError. */
const [A, B] = FAKE_ORGS;
const refused = { problem: { status: 400, code: "validation_failed" } };

describe.each([A, B])("dev fake input checks (%s)", (org) => {
  it("a chat ceiling above int64 or a destination without a boolean enabled is refused", async () => {
    const client = createFakeClient(org);
    const now = await client.request<{
      chat_enabled: boolean;
      chat_ceiling: unknown;
      destinations: Record<string, unknown>[];
    }>("GET", "/v1/notifications/settings");
    const body = {
      chat_enabled: now.chat_enabled,
      chat_ceiling: now.chat_ceiling,
      destinations: now.destinations.map((d) => ({
        channel: d["channel"],
        destination: d["destination"],
        events: d["events"],
        enabled: d["enabled"],
      })),
    };
    await expect(
      client.request("PUT", "/v1/notifications/settings", {
        ...body,
        chat_ceiling: { amount_micros: "9999999999999999999", currency: "USD" },
      }),
    ).rejects.toMatchObject(refused);
    await expect(
      client.request("PUT", "/v1/notifications/settings", {
        ...body,
        destinations: [
          {
            channel: "email",
            destination: "a@b.example",
            events: ["anomaly_alert"],
            enabled: "yes",
          },
        ],
      }),
    ).rejects.toMatchObject(refused);
  });

  it("a wallet limit with a non-string asset or wallet is a 400, not a crash", async () => {
    const client = createFakeClient(org);
    const base = {
      network: "eip155:84532",
      wallet: "0x1111111111111111111111111111111111111111",
      asset: "0x036cbd53842c5426634e7929541ec2318f3dcf7e",
      max_per_payment: null,
      max_per_day: null,
      max_per_month: null,
      allowed_recipients: null,
    };
    await expect(
      client.request("PUT", "/v1/wallets/limits", { ...base, asset: 7 }),
    ).rejects.toMatchObject(refused);
    await expect(
      client.request("PUT", "/v1/wallets/limits", { ...base, wallet: null }),
    ).rejects.toMatchObject(refused);
  });
});
