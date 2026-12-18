import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { webhookDeps } from "../../apps/api/src/main.js";
import { setupActions } from "../../apps/api/test/actions-harness.js";
import { webhookSendSettings } from "../../apps/worker/src/main.js";

const fixtureId = "00000000-0000-4000-8000-000000000001";
const operations = [
  ["GET", "/v1/webhooks/endpoints"],
  ["POST", "/v1/webhooks/endpoints"],
  ["POST", `/v1/webhooks/endpoints/${fixtureId}/state`],
  ["POST", `/v1/webhooks/endpoints/${fixtureId}/test`],
  ["GET", "/v1/webhooks/deliveries"],
  ["POST", `/v1/webhooks/deliveries/${fixtureId}/resend`],
] as const;

describe("outbound webhook integration (ADR-028)", () => {
  let fixture: Awaited<ReturnType<typeof setupActions>> | undefined;
  beforeAll(async () => {
    fixture = await setupActions();
  });
  afterAll(async () => {
    await fixture?.client.close();
  });

  it.each([
    ["absent", {}],
    ["unusable", { LEVYRAIL_PII_KEK: "test-only-not-a-secret" }],
  ])(
    "ADR-028 §2.5 disables all six API operations and worker dispatch with %s PII encryption configuration",
    async (_label, env) => {
      if (fixture === undefined) throw new Error("Webhook fixture did not start");
      const { db } = fixture;
      const send = vi.fn();
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const app = createApp({
          db,
          apiKey: { pepper: "test-only-not-a-secret" },
          ...webhookDeps(db, env),
        });
        for (const [method, path] of operations) {
          const response = await app.request(path, { method });
          expect(response.status, `${method} ${path}`).toBe(404);
          expect(await response.json()).toMatchObject({ code: "not_found" });
        }
        expect(webhookSendSettings({ devPrivateHosts: [] }, env, send)).toBeUndefined();
        expect(send).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith(
          "worker webhook send: off (LEVYRAIL_PII_KEK is not set or not usable)",
        );
        expect(JSON.stringify(log.mock.calls)).not.toContain("test-only-not-a-secret");
      } finally {
        log.mockRestore();
      }
    },
  );
  it.todo(
    "ADR-028 §2.4 independently rechecks a destination at dispatch after it changes from public to private when the local DNS fixture drives both API and worker",
  );
  it.todo(
    "ADR-028 §2.5 preserves a stable delivery identifier across restart and reconciliation when the shared worker clock fixture exercises a lost response",
  );
  it.todo(
    "ADR-028 §2.5 checks retry limits and endpoint suspension together when one fixture drives the sender, delivery records and the next worker pass",
  );
  it.todo(
    "ADR-028 §2.6 verifies tenant and session-role restrictions across endpoint reads, mutations and manual resend in one shared local fixture",
  );
  it.todo(
    "ADR-028 §2.7 keeps stored URL and signing material sealed and omits synthetic identifying text from deliveries when the combined database and transport fixture is ready",
  );
});
