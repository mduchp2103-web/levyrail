import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LEAVE_QUESTION, NOT_AGAIN } from "../src/AddWebhookEndpoint.js";
import { ApiProblem, createApiClient } from "../src/api.js";
import { Link } from "../src/router.js";
import { WebhookEndpoints } from "../src/WebhookEndpoints.js";
import {
  createWebhooksApi,
  type CreatedEndpoint,
  type WebhookEndpoint,
  type WebhooksApi,
} from "../src/webhooks.js";

/**
 * ADR-028 AC-U2 (add, the secret shown once) and AC-U3 (replace: create, then switch off). The
 * secret lives only in the screen's state: never in the URL or in storage, dropped on "Done", on
 * leaving, and on a change of session. Two workspaces on two sites.
 */
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/settings/webhooks");
  localStorage.clear();
  sessionStorage.clear();
});

const SECRET_A = `whsec_${"A".repeat(43)}=`;
const SECRET_B = `whsec_${"b".repeat(42)}g=`;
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
  created_at: "2026-12-17T09:00:00.000Z",
  ...more,
});
const OLD_A = endpoint("00000000-0000-4000-8000-0000000000a1", "https://old.blog-a.example/in", {
  event_types: ["action.execution", "kill_switch.changed"],
});
const NEW_A = endpoint("00000000-0000-4000-8000-0000000000a9", "https://new.blog-a.example/in", {
  event_types: ["action.execution", "kill_switch.changed"],
});
const NEW_B = endpoint("00000000-0000-4000-8000-0000000000b9", "https://hooks.shop-b.example/in");

function fake(
  created: () => Promise<CreatedEndpoint>,
  { list = [OLD_A], off = (e: WebhookEndpoint) => Promise.resolve(e) } = {},
) {
  const calls: string[] = [];
  const api: WebhooksApi = {
    listWebhookEndpoints: vi.fn(() => {
      calls.push("list");
      return Promise.resolve(list);
    }),
    createWebhookEndpoint: vi.fn((url: string) => {
      calls.push(`create ${url}`);
      return created();
    }),
    setWebhookEndpointActive: vi.fn((id: string, active: boolean) => {
      calls.push(`state ${id} ${String(active)}`);
      const e = list.find((x) => x.id === id) ?? OLD_A;
      return off({ ...e, active, disabled_reason: active ? null : "person" });
    }),
  };
  return { api, calls };
}

async function openForm() {
  fireEvent.click(await screen.findByRole("button", { name: "Add an endpoint" }));
}
function fill(url: string, ...events: string[]) {
  fireEvent.change(screen.getByRole("textbox", { name: /URL/ }), { target: { value: url } });
  for (const e of events) fireEvent.click(screen.getByRole("checkbox", { name: e }));
}
async function submit(name = "Add the endpoint") {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
    await Promise.resolve();
  });
}

describe("createWebhookEndpoint: the request and the answer", () => {
  const json = (status: number, body: unknown) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );

  it("sends `{ url, event_types }` with the CSRF token and reads the endpoint and its secret", async () => {
    const seen: unknown[] = [];
    const api = createWebhooksApi(
      createApiClient(
        (_, init) => {
          seen.push([
            init?.method,
            typeof init?.body === "string" ? JSON.parse(init.body) : null,
            new Headers(init?.headers).get("X-CSRF-Token"),
          ]);
          return json(201, { endpoint: NEW_A, secret: SECRET_A });
        },
        () => "__Host-levyrail_csrf=t",
      ),
    );
    expect(await api.createWebhookEndpoint(NEW_A.url, ["action.execution"])).toEqual({
      endpoint: NEW_A,
      secret: SECRET_A,
    });
    expect(seen).toEqual([["POST", { url: NEW_A.url, event_types: ["action.execution"] }, "t"]]);
  });

  it.each([
    ["a secret of another form", { endpoint: NEW_A, secret: "whsec_short" }],
    [
      "a secret whose last character is not canonical",
      { endpoint: NEW_A, secret: `whsec_${"A".repeat(43)}=`.replace("A=", "B=") },
    ],
    ["no secret", { endpoint: NEW_A }],
    ["an extra key", { endpoint: NEW_A, secret: SECRET_A, url: NEW_A.url }],
    ["an endpoint of another shape", { endpoint: { ...NEW_A, id: "x" }, secret: SECRET_A }],
  ])("%s: invalid_response (an unknown outcome)", async (_, body) => {
    const api = createWebhooksApi(
      createApiClient(
        () => json(201, body),
        () => "c=1",
      ),
    );
    const err: unknown = await api
      .createWebhookEndpoint(NEW_A.url, ["action.execution"])
      .catch((e: unknown) => e);
    expect((err as ApiProblem).problem.code).toBe("invalid_response");
  });
});

describe("add an endpoint (AC-U2)", () => {
  it("an API without the create call offers neither Add nor Replace", async () => {
    const { api } = fake(() => Promise.reject(new Error("unused")));
    const readOnly: WebhooksApi = {
      listWebhookEndpoints: api.listWebhookEndpoints,
      setWebhookEndpointActive: api.setWebhookEndpointActive,
    };
    render(<WebhookEndpoints api={readOnly} />);
    await screen.findByRole("button", { name: /^Switch off / });
    expect(screen.queryByRole("button", { name: "Add an endpoint" })).toBe(null);
    expect(screen.queryByRole("button", { name: /^Replace / })).toBe(null);
  });

  it("nothing is sent without a URL or without an event", async () => {
    const { api, calls } = fake(() => Promise.resolve({ endpoint: NEW_A, secret: SECRET_A }));
    render(<WebhookEndpoints api={api} />);
    await openForm();
    await submit();
    expect(screen.getByRole("alert").textContent).toBe("Type the endpoint's URL.");
    fill(NEW_A.url);
    await submit();
    expect(screen.getByRole("alert").textContent).toBe("Choose at least one event to send.");
    expect(calls.filter((c) => c.startsWith("create"))).toEqual([]);
  });

  it("the event list is the closed set of §2.2: never 'all', never the test type", async () => {
    const { api } = fake(() => Promise.resolve({ endpoint: NEW_A, secret: SECRET_A }));
    render(<WebhookEndpoints api={api} />);
    await openForm();
    const names = screen.getAllByRole("checkbox").map((c) => c.closest("label")?.textContent);
    expect(names).toHaveLength(6);
    expect(names.join(" ")).not.toMatch(/all|every|test|ping/i);
  });

  it("the secret is shown once with the line of AC-U2; copy, then Done drops it", async () => {
    const { api } = fake(() => Promise.resolve({ endpoint: NEW_A, secret: SECRET_A }));
    render(<WebhookEndpoints api={api} />);
    await openForm();
    fill(NEW_A.url, "An action ran (or its outcome is unknown)");
    await submit();
    const heading = await screen.findByRole("heading", {
      name: "Signing secret for new.blog-a.example",
    });
    expect(document.activeElement).toBe(heading);
    expect(screen.getByText(SECRET_A)).toBeTruthy();
    expect(screen.getByText(NOT_AGAIN)).toBeTruthy();
    // The new endpoint is in the list at once, without its secret.
    expect(screen.getAllByText("new.blog-a.example").length).toBeGreaterThan(0);
    expect(window.location.href).not.toContain("whsec_");
    const stored = [localStorage, sessionStorage].flatMap((store) =>
      Array.from({ length: store.length }, (_, i) => store.getItem(store.key(i) ?? "") ?? ""),
    );
    expect(stored.join("|")).not.toContain("whsec_");
  });

  it("Copy writes the secret; Done after a copy asks nothing and removes it from the page", async () => {
    const { api } = fake(() => Promise.resolve({ endpoint: NEW_A, secret: SECRET_A }));
    const copy = vi.fn(() => Promise.resolve());
    const confirmLeave = vi.fn(() => true);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: copy },
      configurable: true,
    });
    vi.spyOn(window, "confirm").mockImplementation(confirmLeave);
    try {
      render(<WebhookEndpoints api={api} />);
      await openForm();
      fill(NEW_A.url, "An action ran (or its outcome is unknown)");
      await submit();
      await act(async () => {
        fireEvent.click(await screen.findByRole("button", { name: "Copy the secret" }));
        await Promise.resolve();
      });
      expect(copy).toHaveBeenCalledWith(SECRET_A);
      expect(await screen.findByText("Copied.")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Done" }));
      expect(confirmLeave).not.toHaveBeenCalled();
      expect(document.body.textContent).not.toContain("whsec_");
    } finally {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(navigator, "clipboard");
      vi.restoreAllMocks();
    }
  });

  it("leaving without a copy asks first: a link, Done and closing the tab; no answer, no leave", async () => {
    const { api } = fake(() => Promise.resolve({ endpoint: NEW_A, secret: SECRET_A }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    try {
      window.history.replaceState(null, "", "/settings/webhooks");
      render(
        <>
          <Link to="/keys">API keys</Link>
          <WebhookEndpoints api={api} />
        </>,
      );
      await openForm();
      fill(NEW_A.url, "An action ran (or its outcome is unknown)");
      await submit();
      await screen.findByText(SECRET_A);

      fireEvent.click(screen.getByRole("link", { name: "API keys" }));
      expect(confirm).toHaveBeenLastCalledWith(LEAVE_QUESTION);
      expect(window.location.pathname).toBe("/settings/webhooks");

      fireEvent.click(screen.getByRole("button", { name: "Done" }));
      expect(screen.getByText(SECRET_A)).toBeTruthy();

      const unload = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(unload);
      expect(unload.defaultPrevented).toBe(true);

      // The person says yes: the secret is gone, and links no longer ask.
      confirm.mockReturnValue(true);
      fireEvent.click(screen.getByRole("button", { name: "Done" }));
      expect(document.body.textContent).not.toContain("whsec_");
      confirm.mockClear();
      fireEvent.click(screen.getByRole("link", { name: "API keys" }));
      expect(confirm).not.toHaveBeenCalled();
      expect(window.location.pathname).toBe("/keys");
      const later = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(later);
      expect(later.defaultPrevented).toBe(false);
    } finally {
      confirm.mockRestore();
    }
  });

  it("unmounting drops the secret and the leave check", async () => {
    const { api } = fake(() => Promise.resolve({ endpoint: NEW_A, secret: SECRET_A }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    try {
      const view = render(<WebhookEndpoints api={api} />);
      await openForm();
      fill(NEW_A.url, "An action ran (or its outcome is unknown)");
      await submit();
      await screen.findByText(SECRET_A);
      view.unmount();
      render(<Link to="/keys">API keys</Link>);
      fireEvent.click(screen.getByRole("link", { name: "API keys" }));
      expect(confirm).not.toHaveBeenCalled();
      expect(window.location.pathname).toBe("/keys");
    } finally {
      confirm.mockRestore();
    }
  });

  it("another session: workspace A's secret is gone before workspace B's screen shows", async () => {
    const a = fake(() => Promise.resolve({ endpoint: NEW_A, secret: SECRET_A }));
    const b = fake(() => Promise.resolve({ endpoint: NEW_B, secret: SECRET_B }), { list: [] });
    const view = render(<WebhookEndpoints api={a.api} />);
    await openForm();
    fill(NEW_A.url, "An action ran (or its outcome is unknown)");
    await submit();
    await screen.findByText(SECRET_A);
    view.rerender(<WebhookEndpoints api={b.api} />);
    expect(document.body.textContent).not.toContain(SECRET_A);
    await screen.findByText("No endpoint yet.");
    expect(document.body.textContent).not.toContain("blog-a");
  });

  it("two presses in one turn send one create", async () => {
    const { api } = fake(() => new Promise<CreatedEndpoint>(() => undefined));
    render(<WebhookEndpoints api={api} />);
    await openForm();
    fill(NEW_A.url, "An action ran (or its outcome is unknown)");
    act(() => {
      const add = screen.getByRole("button", { name: "Add the endpoint" });
      fireEvent.click(add);
      fireEvent.click(add);
    });
    expect(api.createWebhookEndpoint).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      new ApiProblem({ status: 400, code: "validation_failed" }),
      "This URL cannot be used. It must start with https://, use port 443, name a public host, and have no user name and no #fragment.",
      1,
    ],
    [
      new ApiProblem({ status: 409, code: "too_many_endpoints" }),
      "No room for another endpoint: at most five can be on, and at most 50 kept. Switch one off first. Nothing was added.",
      1,
    ],
    [
      new ApiProblem({ status: 403, code: "insufficient_role" }),
      "Only an admin or an owner can add an endpoint. Nothing was added.",
      1,
    ],
    [
      new TypeError("network"),
      "No clear answer arrived, so the endpoint may or may not have been added. The list was read again: if a new endpoint is there, switch it off and add another, because its secret cannot be shown.",
      2,
    ],
  ])("%s: said in words, never resent", async (err, words, reads) => {
    const { api } = fake(() => Promise.reject(err));
    render(<WebhookEndpoints api={api} />);
    await openForm();
    fill(NEW_A.url, "An action ran (or its outcome is unknown)");
    await submit();
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(words);
    });
    expect(api.createWebhookEndpoint).toHaveBeenCalledTimes(1);
    expect(api.listWebhookEndpoints).toHaveBeenCalledTimes(reads);
  });
});

describe("replace an endpoint (AC-U3)", () => {
  it("says both send until the old one is off; creates first, then switches the old one off", async () => {
    const { api, calls } = fake(() => Promise.resolve({ endpoint: NEW_A, secret: SECRET_A }));
    render(<WebhookEndpoints api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Replace old.blog-a.example" }));
    expect(
      screen.getByText(
        "The new endpoint is added first, then the old one is switched off. Until the old one is off, both receive deliveries.",
      ),
    ).toBeTruthy();
    // The old endpoint's events are kept as the starting point.
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", {
        name: "The kill switch was turned on or off",
      }).checked,
    ).toBe(true);
    fill(NEW_A.url);
    await submit("Add the new endpoint");
    await screen.findByText(SECRET_A);
    expect(calls.filter((c) => c !== "list")).toEqual([
      `create ${NEW_A.url}`,
      `state ${OLD_A.id} false`,
    ]);
    expect(screen.getByText("The old endpoint (old.blog-a.example) is switched off.")).toBeTruthy();
    expect(screen.getByText("Off: switched off by a person")).toBeTruthy();
  });

  it("the old one's switch fails: the new one stays, and the page says to check the old one", async () => {
    const { api } = fake(() => Promise.resolve({ endpoint: NEW_A, secret: SECRET_A }), {
      off: () => Promise.reject(new TypeError("network")),
    });
    render(<WebhookEndpoints api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Replace old.blog-a.example" }));
    fill(NEW_A.url);
    await submit("Add the new endpoint");
    await screen.findByText(SECRET_A);
    expect(
      screen.getByText(
        "The new endpoint was added, but the old one (old.blog-a.example) may still be on: check it in the list and switch it off.",
      ),
    ).toBeTruthy();
    expect(api.setWebhookEndpointActive).toHaveBeenCalledTimes(1);
  });
});
