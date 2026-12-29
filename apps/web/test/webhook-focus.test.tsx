import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebhookDeliveries } from "../src/WebhookDeliveries.js";
import { WebhookEndpoints } from "../src/WebhookEndpoints.js";
import type {
  CreatedEndpoint,
  WebhookDeliveriesApi,
  WebhookDelivery,
  WebhookEndpoint,
  WebhooksApi,
} from "../src/webhooks.js";

/**
 * Keyboard focus on the webhook pages (WCAG 2.4.3, C7 on ops #5). A press that removes the
 * control that had the focus moves it somewhere that says what happened, never to <body>:
 * "Send again" to the row's note, closing the add form to "Add an endpoint". A clipboard that
 * throws (no Clipboard API) still shows the "select the text" hint. Two workspaces, two sites.
 */
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, "clipboard");
  vi.restoreAllMocks();
});

const U = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const endpoint = (id: string, url: string): WebhookEndpoint => ({
  id,
  url,
  event_types: ["action.execution"],
  active: true,
  disabled_reason: null,
  created_at: "2026-12-17T08:00:00.000Z",
});
const delivery = (n: number, endpointId: string, more: Partial<WebhookDelivery> = {}) =>
  ({
    event_id: `execution:${U(n)}`,
    type: "action.execution",
    endpoint_id: endpointId,
    state: "unknown",
    attempt: 1,
    last_status: null,
    error: "timeout",
    occurred_at: "2026-12-17T08:30:00.000Z",
    next_attempt_at: null,
    ...more,
  }) satisfies WebhookDelivery;

const TENANTS = [
  {
    org: "A",
    host: "hooks.blog-a.example",
    endpoint: endpoint(U(0xa1), "https://hooks.blog-a.example/in"),
    added: endpoint(U(0xa9), "https://new.blog-a.example/in"),
    n: 0xa01,
  },
  {
    org: "B",
    host: "hooks.shop-b.example",
    endpoint: endpoint(U(0xb1), "https://hooks.shop-b.example/in"),
    added: endpoint(U(0xb9), "https://new.shop-b.example/in"),
    n: 0xb01,
  },
] as const;

describe.each(TENANTS)("workspace $org: the focus after Send again", (t) => {
  it("the queued row loses its button, and the focus goes to that row's note, not <body>", async () => {
    const stuck = delivery(t.n, t.endpoint.id);
    const queued = {
      ...stuck,
      state: "pending" as const,
      error: null,
      next_attempt_at: "2026-12-17T08:31:00.000Z",
    };
    const api = {
      listWebhookDeliveries: vi
        .fn<WebhookDeliveriesApi["listWebhookDeliveries"]>()
        .mockResolvedValueOnce({ data: [stuck], next_cursor: null })
        .mockResolvedValue({ data: [queued], next_cursor: null }),
      sendWebhookTest: vi.fn(() => Promise.resolve(queued)),
      resendWebhookDelivery: vi.fn(() => Promise.resolve(queued)),
    } satisfies WebhookDeliveriesApi;
    render(<WebhookDeliveries api={api} endpoints={[t.endpoint]} />);
    const button = await screen.findByRole("button", {
      name: `Send again ${stuck.event_id} to ${t.host}`,
    });
    button.focus();
    fireEvent.click(button);
    // Wait on the focus itself: <body> already holds the note's text before the effect runs.
    await waitFor(() => {
      expect(document.activeElement?.classList.contains("webhook-again-note")).toBe(true);
    });
    const note = document.activeElement;
    expect(note?.textContent).toContain("Queued again");
    expect(note?.closest("tr")?.textContent).toContain(stuck.event_id);
    expect(api.resendWebhookDelivery.mock.calls).toEqual([[stuck.event_id, t.endpoint.id]]);
  });

  it("a button that stays (a refusal) keeps the focus: the focus moves only when it was lost", async () => {
    const stuck = delivery(t.n, t.endpoint.id);
    const { ApiProblem } = await import("../src/api.js");
    const api = {
      listWebhookDeliveries: vi
        .fn<WebhookDeliveriesApi["listWebhookDeliveries"]>()
        .mockResolvedValue({ data: [stuck], next_cursor: null }),
      sendWebhookTest: vi.fn(() => Promise.resolve(stuck)),
      resendWebhookDelivery: vi.fn(() =>
        Promise.reject(
          new ApiProblem({
            title: "Forbidden",
            status: 403,
            code: "insufficient_role",
          }),
        ),
      ),
    } satisfies WebhookDeliveriesApi;
    render(<WebhookDeliveries api={api} endpoints={[t.endpoint]} />);
    const name = `Send again ${stuck.event_id} to ${t.host}`;
    const button = await screen.findByRole("button", { name });
    button.focus();
    fireEvent.click(button);
    await screen.findByText(/Only an admin or an owner can send/);
    expect(document.activeElement).toBe(screen.getByRole("button", { name }));
  });
});

describe.each(TENANTS)("workspace $org: what does not move the focus", (t) => {
  it("the first load takes no focus", async () => {
    const stuck = delivery(t.n, t.endpoint.id);
    const api = {
      listWebhookDeliveries: vi
        .fn<WebhookDeliveriesApi["listWebhookDeliveries"]>()
        .mockResolvedValue({ data: [stuck], next_cursor: null }),
      sendWebhookTest: vi.fn(() => Promise.resolve(stuck)),
      resendWebhookDelivery: vi.fn(() => Promise.resolve(stuck)),
    } satisfies WebhookDeliveriesApi;
    render(<WebhookDeliveries api={api} endpoints={[t.endpoint]} />);
    await screen.findByRole("button", { name: `Send again ${stuck.event_id} to ${t.host}` });
    expect(document.activeElement).toBe(document.body);
  });

  it("an unclear answer: the list is read again, nothing is resent, and the focus goes to the note", async () => {
    const stuck = delivery(t.n, t.endpoint.id);
    const queued = { ...stuck, state: "pending" as const, error: null };
    const api = {
      listWebhookDeliveries: vi
        .fn<WebhookDeliveriesApi["listWebhookDeliveries"]>()
        .mockResolvedValueOnce({ data: [stuck], next_cursor: null })
        .mockResolvedValue({ data: [queued], next_cursor: null }),
      sendWebhookTest: vi.fn(() => Promise.resolve(stuck)),
      resendWebhookDelivery: vi.fn(() => Promise.reject(new TypeError("network"))),
    } satisfies WebhookDeliveriesApi;
    render(<WebhookDeliveries api={api} endpoints={[t.endpoint]} />);
    const button = await screen.findByRole("button", {
      name: `Send again ${stuck.event_id} to ${t.host}`,
    });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => {
      expect(document.activeElement?.classList.contains("webhook-again-note")).toBe(true);
    });
    expect(document.activeElement?.textContent).not.toBe("");
    expect(api.resendWebhookDelivery).toHaveBeenCalledTimes(1);
  });
});

function endpointsApi(t: (typeof TENANTS)[number]) {
  const api: WebhooksApi = {
    listWebhookEndpoints: vi.fn(() => Promise.resolve([t.endpoint])),
    createWebhookEndpoint: vi.fn(() =>
      Promise.resolve<CreatedEndpoint>({ endpoint: t.added, secret: `whsec_${"Q".repeat(43)}=` }),
    ),
    setWebhookEndpointActive: vi.fn((id: string, active: boolean) =>
      Promise.resolve({ ...t.endpoint, id, active }),
    ),
  };
  return api;
}
const addButton = () => screen.getByRole("button", { name: "Add an endpoint" });
async function addOne(url: string) {
  fireEvent.click(await screen.findByRole("button", { name: "Add an endpoint" }));
  fireEvent.change(screen.getByRole("textbox", { name: /URL/ }), { target: { value: url } });
  fireEvent.click(
    screen.getByRole("checkbox", { name: "An action ran (or its outcome is unknown)" }),
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Add the endpoint" }));
    await Promise.resolve();
  });
  await screen.findByRole("button", { name: "Copy the secret" });
}

describe.each(TENANTS)("workspace $org: the focus when the add form closes", (t) => {
  it("Cancel: the focus goes back to Add an endpoint", async () => {
    render(<WebhookEndpoints api={endpointsApi(t)} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add an endpoint" }));
    const cancel = screen.getByRole("button", { name: "Cancel" });
    cancel.focus();
    fireEvent.click(cancel);
    await waitFor(() => {
      expect(document.activeElement).toBe(addButton());
    });
  });

  it("Done after the secret: the focus goes back to Add an endpoint", async () => {
    vi.spyOn(window, "confirm").mockImplementation(() => true);
    render(<WebhookEndpoints api={endpointsApi(t)} />);
    await addOne(t.added.url);
    const done = screen.getByRole("button", { name: "Done" });
    done.focus();
    fireEvent.click(done);
    await waitFor(() => {
      expect(document.activeElement).toBe(addButton());
    });
    expect(document.body.textContent).not.toContain("whsec_");
  });

  it("Done declined (no copy yet, the person stays): the form stays and so does the focus", async () => {
    vi.spyOn(window, "confirm").mockImplementation(() => false);
    render(<WebhookEndpoints api={endpointsApi(t)} />);
    await addOne(t.added.url);
    const done = screen.getByRole("button", { name: "Done" });
    done.focus();
    fireEvent.click(done);
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("button", { name: "Add an endpoint" })).toBeNull();
  });

  it("with no Clipboard API, Copy says to select the text, and claims no copy", async () => {
    Reflect.deleteProperty(navigator, "clipboard");
    render(<WebhookEndpoints api={endpointsApi(t)} />);
    await addOne(t.added.url);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy the secret" }));
      await Promise.resolve();
    });
    expect(
      await screen.findByText("Could not copy: select the text above and copy it."),
    ).toBeTruthy();
    expect(screen.queryByText("Copied.")).toBeNull();
  });
});
