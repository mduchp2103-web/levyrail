// Two small fixes from the reads of 25/12. (1) The deliveries list writes a time it cannot read as
// "time unknown", as ui/Time does, instead of throwing RangeError and taking the page down (C7,
// ops #5 8061510382 nit 2). (2) A link in a stat card's hint takes back its 44px target height, as
// the review link does, so the hint keeps one line's height (C12 on #2350). Two workspaces.
import { cleanup, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebhookDeliveries } from "../src/WebhookDeliveries.js";
import type { WebhookDeliveriesApi, WebhookDelivery, WebhookEndpoint } from "../src/webhooks.js";

afterEach(cleanup);

const U = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const endpoint = (id: string, url: string): WebhookEndpoint => ({
  id,
  url,
  event_types: ["action.execution"],
  active: true,
  disabled_reason: null,
  created_at: "2026-12-17T08:00:00.000Z",
});

describe.each([
  ["A", endpoint(U(0xa1), "https://hooks.blog-a.example/in"), 0xa01],
  ["B", endpoint(U(0xb1), "https://hooks.shop-b.example/in"), 0xb01],
] as const)("workspace %s: an unreadable time in the deliveries", (_org, e, n) => {
  it("reads 'time unknown' and the page stands", async () => {
    const bad: WebhookDelivery = {
      event_id: `execution:${U(n)}`,
      type: "action.execution",
      endpoint_id: e.id,
      state: "pending",
      attempt: 1,
      last_status: null,
      error: null,
      occurred_at: "not a time",
      next_attempt_at: "2026-13-40T99:00:00Z",
    };
    const api = {
      listWebhookDeliveries: vi
        .fn<WebhookDeliveriesApi["listWebhookDeliveries"]>()
        .mockResolvedValue({ data: [bad], next_cursor: null }),
      sendWebhookTest: vi.fn(() => Promise.resolve(bad)),
      resendWebhookDelivery: vi.fn(() => Promise.resolve(bad)),
    } satisfies WebhookDeliveriesApi;
    render(<WebhookDeliveries api={api} endpoints={[e]} />);
    const row = (await screen.findByText(bad.event_id)).closest("tr");
    expect(row?.textContent).toContain("time unknown");
    expect(row?.textContent).not.toContain("Invalid");
  });
});

describe("a link in a stat card's hint", () => {
  it("takes back its 44px height, as the review link does", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8").replace(
      /\/\*[^]*?\*\//g,
      "",
    );
    const rule = (selector: string) =>
      css
        .split("}")
        .find((b) => (b.split("{")[0] ?? "").trim() === selector)
        ?.split("{")[1] ?? "";
    expect(rule(".lr-stat-review > a.go")).toMatch(/margin-block:\s*-12px/);
    expect(rule(".lr-stat-hint > a.go")).toMatch(/margin-block:\s*-12px/);
  });
});
