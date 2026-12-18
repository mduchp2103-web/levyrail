import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { WebhookDeliveries } from "../src/WebhookDeliveries.js";
import { WebhookEndpoints } from "../src/WebhookEndpoints.js";
import type {
  WebhookDeliveriesApi,
  WebhookDelivery,
  WebhookEndpoint,
  WebhooksApi,
} from "../src/webhooks.js";

/**
 * The tones of the Webhooks page (hard rule 6): a receiver's 2xx is an answer, not a check, so
 * "Delivered" and an endpoint that is on are info, never success. Unknown is a warning, failed and
 * off-after-failures are danger, and nothing on the page is green. Two orgs on two sites.
 */
afterEach(() => {
  cleanup();
});

const ORGS = {
  a: {
    id: "00000000-0000-4000-8000-0000000000a1",
    off: "00000000-0000-4000-8000-0000000000a2",
    host: "blog-a.example",
  },
  b: {
    id: "00000000-0000-4000-8000-0000000000b1",
    off: "00000000-0000-4000-8000-0000000000b2",
    host: "shop-b.example",
  },
} as const;
const endpoint = (
  id: string,
  url: string,
  more: Partial<WebhookEndpoint> = {},
): WebhookEndpoint => ({
  id,
  url,
  event_types: ["action.execution"],
  active: true,
  disabled_reason: null,
  created_at: "2026-12-17T08:00:00.000Z",
  ...more,
});
const U = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const delivery = (
  n: number,
  endpointId: string,
  more: Partial<WebhookDelivery>,
): WebhookDelivery => ({
  event_id: `execution:${U(n)}`,
  type: "action.execution",
  endpoint_id: endpointId,
  state: "delivered",
  attempt: 1,
  last_status: 200,
  error: null,
  occurred_at: "2026-12-17T08:30:00.000Z",
  next_attempt_at: null,
  ...more,
});
const never = () => new Promise<never>(() => undefined);
const pillOf = (text: string) => {
  const pill = screen.getByText(text, { selector: ".lr-badge" });
  return pill.className;
};

describe.each(["a", "b"] as const)("Webhooks page tones (org %s)", (org) => {
  const o = ORGS[org];
  const endpoints = [
    endpoint(o.id, `https://hooks.${o.host}/in`),
    endpoint(o.off, `https://ops.${o.host}/in`, { active: false, disabled_reason: "failing" }),
  ];

  it("an endpoint that is on is info, off after failures is danger, nothing is green", async () => {
    const api: WebhooksApi = {
      listWebhookEndpoints: () => Promise.resolve(endpoints),
      setWebhookEndpointActive: never,
    };
    render(<WebhookEndpoints api={api} />);
    await screen.findByText(`hooks.${o.host}`);
    expect(pillOf("On")).toContain("lr-badge--info");
    expect(pillOf("Off: stopped after repeated failures")).toContain("lr-badge--danger");
    expect(document.querySelector(".lr-badge--success")).toBeNull();
  });

  it("delivered is info, unknown a warning, failed danger, nothing is green", async () => {
    const api: WebhookDeliveriesApi = {
      listWebhookDeliveries: () =>
        Promise.resolve({
          data: [
            delivery(1, o.id, {}),
            delivery(2, o.id, { state: "unknown", error: "timeout", last_status: null }),
            delivery(3, o.id, { state: "failed", error: "http", last_status: 500 }),
          ],
          next_cursor: null,
        }),
      sendWebhookTest: never,
      resendWebhookDelivery: never,
    };
    render(<WebhookDeliveries api={api} endpoints={endpoints} />);
    await screen.findByText(`execution:${U(1)}`);
    expect(pillOf("Delivered")).toContain("lr-badge--info");
    expect(pillOf("Unknown")).toContain("lr-badge--warning");
    expect(pillOf("Failed")).toContain("lr-badge--danger");
    expect(document.querySelector(".lr-badge--success")).toBeNull();
  });
});
