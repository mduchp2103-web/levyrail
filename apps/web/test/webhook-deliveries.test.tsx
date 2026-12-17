import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem, createApiClient } from "../src/api.js";
import {
  OFF_WORDS,
  RATE_WINDOW_S,
  UNKNOWN_WORDS,
  WebhookDeliveries,
} from "../src/WebhookDeliveries.js";
import {
  createWebhookDeliveriesApi,
  type WebhookDeliveriesApi,
  type WebhookDelivery,
  type WebhookDeliveryPage,
  type WebhookEndpoint,
} from "../src/webhooks.js";

/**
 * Outbound webhooks, the deliveries, the test and the resend (ADR-028 AC-U4, AC-U5, AC-U6). Two
 * workspaces on two sites: each sees only its own deliveries. Every press is one request, never
 * resent (hard rule 5); the list is read again after it.
 */
afterEach(() => {
  cleanup();
});

const ID = {
  a1: "00000000-0000-4000-8000-0000000000a1",
  a2: "00000000-0000-4000-8000-0000000000a2",
  b1: "00000000-0000-4000-8000-0000000000b1",
};
const U = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const endpoint = (id: string, url: string, active = true): WebhookEndpoint => ({
  id,
  url,
  event_types: ["action.execution"],
  active,
  disabled_reason: active ? null : "person",
  created_at: "2026-12-17T08:00:00.000Z",
});
const delivery = (n: number, more: Partial<WebhookDelivery> = {}): WebhookDelivery => ({
  event_id: `execution:${U(n)}`,
  type: "action.execution",
  endpoint_id: ID.a1,
  state: "delivered",
  attempt: 1,
  last_status: 200,
  error: null,
  occurred_at: "2026-12-17T08:30:00.000Z",
  next_attempt_at: null,
  ...more,
});
const ENDPOINTS_A = [
  endpoint(ID.a1, "https://hooks.blog-a.example/in?token=abc"),
  endpoint(ID.a2, "https://ops.blog-a.example/in"),
];
const FAILED = delivery(1, { state: "failed", error: "http", last_status: 500 });
const UNKNOWN = delivery(2, { state: "unknown", error: "timeout", last_status: null });
const REFUSED = delivery(3, {
  endpoint_id: ID.a2,
  state: "failed",
  error: "destination_refused",
  last_status: null,
});
const PENDING = delivery(4, { state: "pending", next_attempt_at: "2026-12-17T08:31:00.000Z" });
const DELIVERED = delivery(5);
const PAGE_A: WebhookDeliveryPage = {
  data: [FAILED, UNKNOWN, REFUSED, PENDING, DELIVERED],
  next_cursor: null,
};
const PAGE_B: WebhookDeliveryPage = {
  data: [
    delivery(9, { endpoint_id: ID.b1, state: "unknown", error: "connect", last_status: null }),
  ],
  next_cursor: null,
};

function fake(page: WebhookDeliveryPage = PAGE_A) {
  const api = {
    listWebhookDeliveries: vi.fn<WebhookDeliveriesApi["listWebhookDeliveries"]>(() =>
      Promise.resolve(page),
    ),
    sendWebhookTest: vi.fn((id: string) =>
      Promise.resolve(
        delivery(7, {
          event_id: `ping:${U(7)}`,
          type: "webhook.ping",
          endpoint_id: id,
          state: "pending",
          next_attempt_at: "2026-12-17T08:31:00.000Z",
        }),
      ),
    ),
    resendWebhookDelivery: vi.fn((eventId: string, endpointId: string) =>
      Promise.resolve(
        delivery(1, {
          event_id: eventId,
          endpoint_id: endpointId,
          state: "pending",
          next_attempt_at: "2026-12-17T08:31:00.000Z",
        }),
      ),
    ),
  } satisfies WebhookDeliveriesApi;
  return api;
}
const rowOf = (eventId: string) => {
  const row = screen.getByText(eventId).closest("tr");
  if (row === null) throw new Error("no row");
  return row;
};
const againFor = (eventId: string, host: string) =>
  screen.getByRole("button", { name: `Send again ${eventId} to ${host}` });

describe("the deliveries client (api-spec §4.19)", () => {
  const json = (status: number, body: unknown) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  function client(answer: (method: string, url: string, body: unknown) => Promise<Response>) {
    const asked: { method: string; url: string; body: unknown }[] = [];
    const c = createApiClient(
      (url, init) => {
        const u = url instanceof Request ? url.url : url.toString();
        const raw = init?.body;
        const body: unknown = typeof raw === "string" ? JSON.parse(raw) : undefined;
        const method = init?.method ?? "GET";
        asked.push({ method, url: u, body });
        return answer(method, u, body);
      },
      () => "__Host-levyrail_csrf=csrf",
    );
    return { api: createWebhookDeliveriesApi(c), asked };
  }

  it("lists a page, asks the next with its cursor, and reads each delivery strictly", async () => {
    const { api, asked } = client(() => json(200, { data: [FAILED, PENDING], next_cursor: "c_2" }));
    expect(await api.listWebhookDeliveries(null)).toEqual({
      data: [FAILED, PENDING],
      next_cursor: "c_2",
    });
    await api.listWebhookDeliveries("c_2");
    expect(asked.map((a) => `${a.method} ${a.url}`)).toEqual([
      "GET /v1/webhooks/deliveries",
      "GET /v1/webhooks/deliveries?cursor=c_2",
    ]);
  });

  it.each([
    ["a pending delivery without a next attempt", { ...PENDING, next_attempt_at: null }],
    [
      "a failed delivery with a next attempt",
      { ...FAILED, next_attempt_at: PENDING.next_attempt_at },
    ],
    ["an error that is not a string", { ...FAILED, error: 7 }],
    ["a status above 999", { ...FAILED, last_status: 1000 }],
    ["a body", { ...FAILED, body: "{}" }],
    ["a URL", { ...FAILED, url: "https://hooks.blog-a.example/in?token=abc" }],
    ["an event id of another form", { ...FAILED, event_id: "execution:1" }],
  ])("refuses a list holding %s", async (_, row) => {
    const { api } = client(() => json(200, { data: [row], next_cursor: null }));
    await expect(api.listWebhookDeliveries(null)).rejects.toMatchObject({
      problem: { code: "invalid_response" },
    });
  });

  it("sends a test to that endpoint only, and reads the answer as that endpoint's queued ping", async () => {
    const ping = { ...PENDING, event_id: `ping:${U(7)}`, type: "webhook.ping" };
    const { api, asked } = client(() => json(202, ping));
    expect(await api.sendWebhookTest(ID.a1)).toEqual(ping);
    expect(asked[0]).toMatchObject({
      method: "POST",
      url: `/v1/webhooks/endpoints/${ID.a1}/test`,
      body: undefined,
    });
    const other = client(() => json(202, { ...ping, endpoint_id: ID.a2 }));
    await expect(other.api.sendWebhookTest(ID.a1)).rejects.toMatchObject({
      problem: { code: "invalid_response" },
    });
  });

  it("resends one pair by its event id and endpoint, and reads the answer as that pair, queued", async () => {
    const queued = {
      ...FAILED,
      state: "pending",
      error: null,
      next_attempt_at: PENDING.next_attempt_at,
    };
    const { api, asked } = client(() => json(202, queued));
    expect(await api.resendWebhookDelivery(FAILED.event_id, ID.a1)).toEqual(queued);
    expect(asked[0]).toMatchObject({
      method: "POST",
      url: `/v1/webhooks/deliveries/${encodeURIComponent(FAILED.event_id)}/resend`,
      body: { endpoint_id: ID.a1 },
    });
    const notQueued = client(() => json(202, FAILED));
    await expect(notQueued.api.resendWebhookDelivery(FAILED.event_id, ID.a1)).rejects.toMatchObject(
      { problem: { code: "invalid_response" } },
    );
  });
});

describe("the deliveries list (AC-U4)", () => {
  it("a type or error this page does not know is read and shown as it is (open sets)", async () => {
    const later = delivery(6, { type: "budget.exhausted", state: "failed", error: "quota" });
    render(
      <WebhookDeliveries
        api={fake({ data: [later], next_cursor: null })}
        endpoints={ENDPOINTS_A}
      />,
    );
    await screen.findByText(later.event_id);
    expect(rowOf(later.event_id).textContent).toContain("budget.exhausted");
    expect(rowOf(later.event_id).textContent).toContain("quota");
  });

  it("shows each state and closed error in words, and explains unknown", async () => {
    render(<WebhookDeliveries api={fake()} endpoints={ENDPOINTS_A} />);
    await screen.findByText(FAILED.event_id);
    expect(rowOf(FAILED.event_id).textContent).toContain("The receiver answered 500");
    expect(rowOf(UNKNOWN.event_id).textContent).toContain(UNKNOWN_WORDS);
    expect(rowOf(UNKNOWN.event_id).textContent).toContain("No answer in time");
    expect(rowOf(REFUSED.event_id).textContent).toContain("The address was refused");
    expect(rowOf(REFUSED.event_id).textContent).toContain("ops.blog-a.example");
    expect(rowOf(PENDING.event_id).textContent).toContain("Next try 2026-12-17 08:31 UTC");
    // The endpoint is named by its host: a query of the URL may hold a token.
    expect(document.body.textContent).not.toContain("token=abc");
  });

  it("offers Send again on failed and unknown only", async () => {
    render(<WebhookDeliveries api={fake()} endpoints={ENDPOINTS_A} />);
    await screen.findByText(FAILED.event_id);
    for (const d of [FAILED, UNKNOWN, REFUSED])
      expect(rowOf(d.event_id).querySelector("button")?.textContent).toBe("Send again");
    for (const d of [PENDING, DELIVERED])
      expect(rowOf(d.event_id).querySelector("button")).toBe(null);
  });

  it("offers no Send again when the endpoint is off or no longer listed, and says why", async () => {
    const api = fake();
    render(
      <WebhookDeliveries
        api={api}
        endpoints={[
          endpoint(ID.a1, "https://hooks.blog-a.example/in"),
          endpoint(ID.a2, "https://ops.blog-a.example/in", false),
        ]}
      />,
    );
    await screen.findByText(REFUSED.event_id);
    // REFUSED goes to a2, which is off: the server would close a resend without a request.
    expect(rowOf(REFUSED.event_id).querySelector("button")).toBe(null);
    expect(rowOf(REFUSED.event_id).textContent).toContain(OFF_WORDS);
    expect(rowOf(FAILED.event_id).querySelector("button")?.textContent).toBe("Send again");
    cleanup();
    render(
      <WebhookDeliveries
        api={api}
        endpoints={[endpoint(ID.a2, "https://ops.blog-a.example/in")]}
      />,
    );
    await screen.findByText(FAILED.event_id);
    // FAILED goes to a1, no longer listed.
    expect(rowOf(FAILED.event_id).querySelector("button")).toBe(null);
    expect(rowOf(FAILED.event_id).textContent).toContain(OFF_WORDS);
    expect(api.resendWebhookDelivery).not.toHaveBeenCalled();
  });

  it("Send again sends one request for that pair, then reads the list again", async () => {
    const api = fake();
    render(<WebhookDeliveries api={api} endpoints={ENDPOINTS_A} />);
    await screen.findByText(UNKNOWN.event_id);
    const queued = {
      ...UNKNOWN,
      state: "pending" as const,
      error: null,
      next_attempt_at: PENDING.next_attempt_at,
    };
    api.listWebhookDeliveries.mockResolvedValueOnce({ ...PAGE_A, data: [FAILED, queued] });
    fireEvent.click(againFor(UNKNOWN.event_id, "hooks.blog-a.example"));
    await waitFor(() => {
      expect(rowOf(UNKNOWN.event_id).textContent).toContain("Queued again");
    });
    expect(api.resendWebhookDelivery.mock.calls).toEqual([[UNKNOWN.event_id, ID.a1]]);
    expect(api.listWebhookDeliveries).toHaveBeenCalledTimes(2);
    // The list read again shows it queued: no second press is offered.
    expect(rowOf(UNKNOWN.event_id).querySelector("button")).toBe(null);
  });

  it("two presses in one turn send one resend", async () => {
    const api = fake();
    render(<WebhookDeliveries api={api} endpoints={ENDPOINTS_A} />);
    await screen.findByText(FAILED.event_id);
    const button = againFor(FAILED.event_id, "hooks.blog-a.example");
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
      fireEvent.click(againFor(UNKNOWN.event_id, "hooks.blog-a.example"));
    });
    await waitFor(() => {
      expect(api.listWebhookDeliveries).toHaveBeenCalledTimes(2);
    });
    expect(api.resendWebhookDelivery).toHaveBeenCalledTimes(1);
  });

  it("after an unclear answer reads the list again and sends nothing more by itself", async () => {
    const api = fake();
    api.resendWebhookDelivery.mockRejectedValueOnce(new TypeError("network"));
    render(<WebhookDeliveries api={api} endpoints={ENDPOINTS_A} />);
    await screen.findByText(FAILED.event_id);
    fireEvent.click(againFor(FAILED.event_id, "hooks.blog-a.example"));
    await waitFor(() => {
      expect(rowOf(FAILED.event_id).textContent).toContain("No clear answer arrived");
    });
    expect(api.resendWebhookDelivery).toHaveBeenCalledTimes(1);
    expect(api.listWebhookDeliveries).toHaveBeenCalledTimes(2);
  });

  it("a delivery no longer resendable is said so, and the list is read again", async () => {
    const api = fake();
    api.resendWebhookDelivery.mockRejectedValueOnce(
      new ApiProblem({ status: 409, code: "delivery_not_resendable" }),
    );
    render(<WebhookDeliveries api={api} endpoints={ENDPOINTS_A} />);
    await screen.findByText(FAILED.event_id);
    fireEvent.click(againFor(FAILED.event_id, "hooks.blog-a.example"));
    await waitFor(() => {
      expect(rowOf(FAILED.event_id).textContent).toContain("no longer failed or unknown");
    });
    expect(api.listWebhookDeliveries).toHaveBeenCalledTimes(2);
  });

  it("a 429 shows the wait, holds both sends back until it is over, then allows one press", async () => {
    let clock = 1_000_000;
    const api = fake();
    api.resendWebhookDelivery.mockRejectedValueOnce(
      new ApiProblem({ status: 429, code: "rate_limited" }),
    );
    render(<WebhookDeliveries api={api} endpoints={ENDPOINTS_A} now={() => clock} />);
    await screen.findByText(FAILED.event_id);
    fireEvent.click(againFor(FAILED.event_id, "hooks.blog-a.example"));
    await waitFor(() => {
      expect(document.body.textContent).toContain(`Wait ${String(RATE_WINDOW_S)} seconds`);
    });
    expect(api.listWebhookDeliveries).toHaveBeenCalledTimes(1);
    expect(againFor(UNKNOWN.event_id, "hooks.blog-a.example").getAttribute("aria-disabled")).toBe(
      "true",
    );
    fireEvent.click(againFor(UNKNOWN.event_id, "hooks.blog-a.example"));
    fireEvent.click(screen.getByRole("button", { name: "Send a test to hooks.blog-a.example" }));
    await Promise.resolve();
    expect(api.resendWebhookDelivery).toHaveBeenCalledTimes(1);
    expect(api.sendWebhookTest).not.toHaveBeenCalled();
    clock += RATE_WINDOW_S * 1000;
    fireEvent.click(againFor(UNKNOWN.event_id, "hooks.blog-a.example"));
    await waitFor(() => {
      expect(api.resendWebhookDelivery).toHaveBeenCalledTimes(2);
    });
  });

  it("a viewer's press is refused in words and nothing is sent", async () => {
    const api = fake();
    api.resendWebhookDelivery.mockRejectedValueOnce(
      new ApiProblem({ status: 403, code: "insufficient_role" }),
    );
    render(<WebhookDeliveries api={api} endpoints={ENDPOINTS_A} />);
    await screen.findByText(FAILED.event_id);
    fireEvent.click(againFor(FAILED.event_id, "hooks.blog-a.example"));
    await waitFor(() => {
      expect(rowOf(FAILED.event_id).textContent).toContain(
        "Only an admin or an owner can send. Nothing was sent.",
      );
    });
  });

  it("shows more with the cursor, without repeating a row", async () => {
    const api = fake();
    api.listWebhookDeliveries.mockResolvedValueOnce({ data: [FAILED], next_cursor: "c_2" });
    api.listWebhookDeliveries.mockResolvedValueOnce({
      data: [FAILED, DELIVERED],
      next_cursor: null,
    });
    render(<WebhookDeliveries api={api} endpoints={ENDPOINTS_A} />);
    fireEvent.click(await screen.findByRole("button", { name: "Show more deliveries" }));
    await screen.findByText(DELIVERED.event_id);
    expect(api.listWebhookDeliveries.mock.calls).toEqual([[null], ["c_2"]]);
    expect(screen.getAllByText(FAILED.event_id)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Show more deliveries" })).toBe(null);
  });

  it("another workspace's session shows only its own deliveries", async () => {
    const a = fake(PAGE_A);
    const b = fake(PAGE_B);
    const { rerender } = render(<WebhookDeliveries api={a} endpoints={ENDPOINTS_A} />);
    await screen.findByText(FAILED.event_id);
    rerender(
      <WebhookDeliveries api={b} endpoints={[endpoint(ID.b1, "https://hooks.shop-b.example")]} />,
    );
    expect(screen.queryByText(FAILED.event_id)).toBe(null);
    await screen.findByText(PAGE_B.data[0]?.event_id ?? "");
    expect(document.body.textContent).toContain("hooks.shop-b.example");
    expect(document.body.textContent).not.toContain("blog-a.example");
  });
});

describe("send a test (AC-U5, AC-U6)", () => {
  it("sends one ping to the chosen endpoint, says it was queued, not taken, and reads the list again", async () => {
    const api = fake();
    render(<WebhookDeliveries api={api} endpoints={ENDPOINTS_A} />);
    await screen.findByText(FAILED.event_id);
    fireEvent.change(screen.getByRole("combobox", { name: "Endpoint to test" }), {
      target: { value: ID.a2 },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send a test to ops.blog-a.example" }));
    await screen.findByText(/Test queued for ops\.blog-a\.example/);
    expect(api.sendWebhookTest.mock.calls).toEqual([[ID.a2]]);
    expect(api.listWebhookDeliveries).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("not that the receiver took it");
  });

  it("offers no test while every endpoint is off, and says why", async () => {
    render(
      <WebhookDeliveries
        api={fake()}
        endpoints={[endpoint(ID.a1, "https://hooks.blog-a.example", false)]}
      />,
    );
    await screen.findByText(FAILED.event_id);
    expect(screen.queryByRole("button", { name: /Send a test/ })).toBe(null);
    expect(document.body.textContent).toContain("Switch an endpoint on to send a test.");
  });

  it("a test of an endpoint switched off meanwhile is said so", async () => {
    const api = fake();
    api.sendWebhookTest.mockRejectedValueOnce(
      new ApiProblem({ status: 409, code: "endpoint_inactive" }),
    );
    render(<WebhookDeliveries api={api} endpoints={ENDPOINTS_A} />);
    await screen.findByText(FAILED.event_id);
    fireEvent.click(screen.getByRole("button", { name: "Send a test to hooks.blog-a.example" }));
    await screen.findByText("This endpoint is off. Nothing was sent; switch it on first.");
  });

  it("no text claims more than was done", async () => {
    render(<WebhookDeliveries api={fake()} endpoints={ENDPOINTS_A} />);
    await screen.findByText(FAILED.event_id);
    fireEvent.click(screen.getByRole("button", { name: "Send a test to hooks.blog-a.example" }));
    await screen.findByText(/Test queued/);
    const text = document.body.textContent.toLowerCase();
    for (const word of ["secure", "guaranteed", "real time", "real-time", "processed"])
      expect(text).not.toContain(word);
  });
});
