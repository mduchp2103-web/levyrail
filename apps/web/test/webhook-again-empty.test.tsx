// On a phone a delivery with nothing to send again shows no "Send again" label over an empty cell
// (C12's nit on #1629): that cell holds only the empty status line, which the page's CSS marks so
// the stacked label is not drawn. Two workspaces on two sites (rule 16).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { WebhookDeliveries } from "../src/WebhookDeliveries.js";
import type { WebhookDelivery, WebhookEndpoint } from "../src/webhooks.js";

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
const delivery = (n: number, endpoint_id: string, state: WebhookDelivery["state"]) =>
  ({
    event_id: `execution:${U(n)}`,
    type: "action.execution",
    endpoint_id,
    state,
    attempt: 1,
    last_status: state === "delivered" ? 200 : 500,
    error: state === "delivered" ? null : "http",
    occurred_at: "2026-12-17T08:30:00.000Z",
    next_attempt_at: null,
  }) satisfies WebhookDelivery;
const SITES = {
  a: { id: U(0xa1), url: "https://hooks.blog-a.example/in" },
  b: { id: U(0xb1), url: "https://hooks.shop-b.example/in" },
};
const api = (data: WebhookDelivery[]) => ({
  listWebhookDeliveries: () => Promise.resolve({ data, next_cursor: null }),
  sendWebhookTest: () => Promise.reject(new Error("not used")),
  resendWebhookDelivery: () => Promise.reject(new Error("not used")),
});
const againCell = (eventId: string) => {
  const row = screen.getByText(eventId).closest("tr");
  if (row === null) throw new Error("no row");
  const cell = within(row)
    .getAllByRole("cell")
    .find((c) => c.dataset["label"] === "Send again");
  if (cell === undefined) throw new Error("no Send again cell");
  return cell;
};

describe("deliveries: no Send again label over an empty cell", () => {
  for (const site of ["a", "b"] as const)
    it(`site ${site}: a delivered row's cell holds only the empty, marked status line`, async () => {
      const { id, url } = SITES[site];
      const delivered = delivery(1, id, "delivered");
      const failed = delivery(2, id, "failed");
      render(<WebhookDeliveries api={api([delivered, failed])} endpoints={[endpoint(id, url)]} />);
      await screen.findByText(delivered.event_id);
      const empty = againCell(delivered.event_id);
      expect(empty.children).toHaveLength(1);
      expect(empty.firstElementChild?.className).toBe("webhook-again-note");
      expect(empty.firstElementChild?.textContent).toBe("");
      // A row with something to do keeps its button, so its label stays.
      expect(within(againCell(failed.event_id)).getByRole("button")).toBeTruthy();
    });

  it("the page's CSS drops the stacked label of such a cell", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "webhooks.css"), "utf8");
    expect(css).toMatch(
      /td:has\(> \.webhook-again-note:only-child:empty\)::before \{\s*content: none;/,
    );
  });
});
