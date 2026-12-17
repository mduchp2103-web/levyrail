import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { ApiProblem, createApiClient } from "../src/api.js";
import { stateWords, WebhookEndpoints } from "../src/WebhookEndpoints.js";
import { createWebhooksApi, type WebhookEndpoint, type WebhooksApi } from "../src/webhooks.js";

/**
 * Outbound webhooks, the endpoints (ADR-028 AC-U1, AC-U6, §2.6). The routes are `planned`: the
 * screen is mounted, linked and titled only when `VITE_WEBHOOKS` is "1". Two workspaces on two
 * sites: each sees only its own endpoints, and the URL as the server gave it (whole for an admin,
 * host only for a viewer).
 */
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
  document.title = "Levyrail";
});

const ID = {
  a1: "00000000-0000-4000-8000-0000000000a1",
  a2: "00000000-0000-4000-8000-0000000000a2",
  b1: "00000000-0000-4000-8000-0000000000b1",
};
const endpoint = (
  id: string,
  url: string,
  more: Partial<WebhookEndpoint> = {},
): WebhookEndpoint => ({
  id,
  url,
  event_types: ["action.execution", "kill_switch.changed"],
  active: true,
  disabled_reason: null,
  created_at: "2026-12-17T08:00:00.000Z",
  ...more,
});
const LISTS = {
  // An admin of A reads whole URLs; a viewer of B the scheme and host only (the server decides).
  a: [
    endpoint(ID.a1, "https://hooks.blog-a.example/levyrail?token=abc"),
    endpoint(ID.a2, "https://ops.blog-a.example/in", { active: false, disabled_reason: "failing" }),
  ],
  b: [endpoint(ID.b1, "https://hooks.shop-b.example", { event_types: ["*"] })],
};
const SESSIONS = {
  a: {
    user: { id: "00000000-0000-4000-8000-0000000000aa", display_name: "Ann", email: "a@a.example" },
    org: { id: "00000000-0000-4000-8000-00000000a0a0", name: "Workspace A" },
    expires_at: "2030-01-01T00:00:00Z",
  },
  b: {
    user: { id: "00000000-0000-4000-8000-0000000000bb", display_name: "Bo", email: "b@b.example" },
    org: { id: "00000000-0000-4000-8000-00000000b0b0", name: "Workspace B" },
    expires_at: "2030-01-01T00:00:00Z",
  },
} as const;
const json = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );

function open(path: string, account: "a" | "b") {
  window.history.replaceState(null, "", path);
  const asked: string[] = [];
  const client = createApiClient(
    (url, init) => {
      const key = `${init?.method ?? "GET"} ${new URL(url instanceof Request ? url.url : url, "http://x").pathname}`;
      asked.push(key);
      if (key === "GET /v1/session") return json(200, SESSIONS[account]);
      if (key === "GET /v1/webhooks/endpoints") return json(200, { endpoints: LISTS[account] });
      return new Promise<Response>(() => undefined);
    },
    () => "__Host-levyrail_csrf=csrf",
  );
  render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
  return asked;
}

describe("Webhooks screen behind VITE_WEBHOOKS", () => {
  it("flag off: no nav link, the page is not found, and the route is never asked", async () => {
    const asked = open("/settings/webhooks", "a");
    await screen.findByRole("heading", { name: "Page not found" });
    expect(screen.queryByRole("link", { name: "Webhooks" })).toBeNull();
    expect(asked).not.toContain("GET /v1/webhooks/endpoints");
  });

  it("flag on, workspace A: its endpoints, whole URLs as given, states and events in words", async () => {
    vi.stubEnv("VITE_WEBHOOKS", "1");
    open("/settings/webhooks", "a");
    await screen.findByRole("heading", { name: "Webhooks", level: 1 });
    expect(screen.getByRole("link", { name: "Webhooks" }).getAttribute("href")).toBe(
      "/settings/webhooks",
    );
    await screen.findByText("hooks.blog-a.example");
    expect(screen.getByText("https://hooks.blog-a.example/levyrail?token=abc")).toBeTruthy();
    expect(screen.getByText("Off: stopped after repeated failures")).toBeTruthy();
    expect(screen.getAllByText("The kill switch was turned on or off")).toHaveLength(2);
    await waitFor(() => {
      expect(document.title).toBe("Webhooks · Levyrail");
    });
  });

  it("flag on: the deliveries are asked once the endpoints are read; flag off: never", async () => {
    vi.stubEnv("VITE_WEBHOOKS", "1");
    const asked = open("/settings/webhooks", "a");
    await screen.findByRole("heading", { name: "Deliveries", level: 2 });
    await waitFor(() => {
      expect(asked).toContain("GET /v1/webhooks/deliveries");
    });
    expect(asked.indexOf("GET /v1/webhooks/endpoints")).toBeLessThan(
      asked.indexOf("GET /v1/webhooks/deliveries"),
    );
    cleanup();
    vi.unstubAllEnvs();
    window.history.replaceState(null, "", "/");
    const off = open("/settings/webhooks", "a");
    await screen.findByRole("heading", { name: "Page not found" });
    expect(off).not.toContain("GET /v1/webhooks/deliveries");
  });

  it("flag on, workspace B: only its own endpoint, host only, nothing of A", async () => {
    vi.stubEnv("VITE_WEBHOOKS", "1");
    open("/settings/webhooks", "b");
    await screen.findByText("hooks.shop-b.example");
    expect(screen.queryByText(/^https:/)).toBeNull(); // no path or query to show
    expect(screen.getByText("Every event (set before this page existed)")).toBeTruthy();
    expect(document.body.textContent).not.toContain("blog-a");
  });
});

describe("stateWords (AC-U1)", () => {
  it("on, or off and why", () => {
    expect(stateWords(endpoint(ID.a1, "https://x.example"))).toBe("On");
    const off = (r: WebhookEndpoint["disabled_reason"]) =>
      stateWords(endpoint(ID.a1, "https://x.example", { active: false, disabled_reason: r }));
    expect(off("person")).toBe("Off: switched off by a person");
    expect(off("failing")).toBe("Off: stopped after repeated failures");
    expect(off(null)).toBe("Off");
  });
});

describe("createWebhooksApi: answers read as the contract", () => {
  const api = (answer: () => Promise<Response>) =>
    createWebhooksApi(createApiClient(answer, () => "__Host-levyrail_csrf=t"));
  const code = (p: Promise<unknown>) =>
    p.then(
      () => "ok",
      (e: unknown) => (e instanceof ApiProblem ? e.problem.code : "other"),
    );

  it("a list of the contract's shape is read", async () => {
    expect(await api(() => json(200, { endpoints: LISTS.a })).listWebhookEndpoints()).toEqual(
      LISTS.a,
    );
  });

  it.each([
    ["an extra key", { endpoints: [{ ...LISTS.a[0], secret: "whsec_x" }] }],
    ["on with a reason", { endpoints: [{ ...LISTS.a[0], disabled_reason: "person" }] }],
    ["an event type that is not a string", { endpoints: [{ ...LISTS.a[0], event_types: [3] }] }],
    ["an empty event type", { endpoints: [{ ...LISTS.a[0], event_types: [""] }] }],
    ["the same id twice", { endpoints: [LISTS.a[0], LISTS.a[0]] }],
    ["no list", {}],
  ])("%s: invalid_response, nothing shown", async (_, body) => {
    expect(await code(api(() => json(200, body)).listWebhookEndpoints())).toBe("invalid_response");
  });

  it("an event type this page does not know is read, and shown as it is (an open set)", async () => {
    const later = endpoint(ID.a1, "https://hooks.blog-a.example", {
      event_types: ["action.execution", "budget.exhausted"],
    });
    expect(await api(() => json(200, { endpoints: [later] })).listWebhookEndpoints()).toEqual([
      later,
    ]);
    render(
      <WebhookEndpoints
        api={{
          listWebhookEndpoints: () => Promise.resolve([later]),
          createWebhookEndpoint: vi.fn(),
          setWebhookEndpointActive: vi.fn(),
        }}
      />,
    );
    expect(await screen.findByText("budget.exhausted")).toBeTruthy();
  });

  it("a switch answer must be that endpoint, in that state", async () => {
    const on = LISTS.a[0];
    if (on === undefined) throw new Error("fixture");
    expect(await code(api(() => json(200, on)).setWebhookEndpointActive(ID.a1, false))).toBe(
      "invalid_response",
    );
    expect(await code(api(() => json(200, on)).setWebhookEndpointActive(ID.a2, true))).toBe(
      "invalid_response",
    );
    expect(await code(api(() => json(200, on)).setWebhookEndpointActive(ID.a1, true))).toBe("ok");
  });

  it("the switch sends `{ active }` to the endpoint's state route, with the CSRF token", async () => {
    const seen: { url: string; body: unknown; csrf: string | null }[] = [];
    const off = { ...LISTS.a[0], active: false, disabled_reason: "person" };
    await createWebhooksApi(
      createApiClient(
        (url, init) => {
          seen.push({
            url: url instanceof Request ? url.url : url.toString(),
            body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
            csrf: new Headers(init?.headers).get("X-CSRF-Token"),
          });
          return json(200, off);
        },
        () => "__Host-levyrail_csrf=t",
      ),
    ).setWebhookEndpointActive(ID.a1, false);
    expect(seen).toEqual([
      { url: `/v1/webhooks/endpoints/${ID.a1}/state`, body: { active: false }, csrf: "t" },
    ]);
  });
});

describe("switching an endpoint", () => {
  function fake(set: WebhooksApi["setWebhookEndpointActive"], list = LISTS.a) {
    const listWebhookEndpoints = vi.fn(() => Promise.resolve(list));
    return {
      api: { listWebhookEndpoints, setWebhookEndpointActive: set, createWebhookEndpoint: vi.fn() },
      listWebhookEndpoints,
    };
  }
  const off = (host: string) => screen.getByRole("button", { name: `Switch off ${host}` });

  it("a success shows the server's endpoint and says what it means", async () => {
    const set = vi.fn((id: string, active: boolean) =>
      Promise.resolve(
        endpoint(id, "https://hooks.blog-a.example/levyrail?token=abc", {
          active,
          disabled_reason: active ? null : "person",
        }),
      ),
    );
    render(<WebhookEndpoints api={fake(set).api} />);
    await screen.findByText("hooks.blog-a.example");
    await act(async () => {
      fireEvent.click(off("hooks.blog-a.example"));
      await Promise.resolve();
    });
    expect(set).toHaveBeenCalledWith(ID.a1, false);
    expect(await screen.findByText("Switched off. Nothing more is sent to it.")).toBeTruthy();
    expect(screen.getByText("Off: switched off by a person")).toBeTruthy();
  });

  it("two presses in one turn send one request", async () => {
    const set = vi.fn(() => new Promise<WebhookEndpoint>(() => undefined));
    render(<WebhookEndpoints api={fake(set).api} />);
    await screen.findByText("hooks.blog-a.example");
    act(() => {
      fireEvent.click(off("hooks.blog-a.example"));
      fireEvent.click(off("hooks.blog-a.example"));
      fireEvent.click(screen.getByRole("button", { name: "Switch on ops.blog-a.example" }));
    });
    expect(set).toHaveBeenCalledTimes(1);
  });

  it("409 too_many_endpoints: said in words, the state stays", async () => {
    const set = vi.fn(() =>
      Promise.reject(new ApiProblem({ status: 409, code: "too_many_endpoints" })),
    );
    render(<WebhookEndpoints api={fake(set).api} />);
    await screen.findByText("ops.blog-a.example");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Switch on ops.blog-a.example" }));
      await Promise.resolve();
    });
    expect(
      await screen.findByText("At most five endpoints can be on at once. Nothing was changed."),
    ).toBeTruthy();
    expect(screen.getByText("Off: stopped after repeated failures")).toBeTruthy();
  });

  it("403 insufficient_role and an unclear answer: the list is read again, nothing is resent", async () => {
    for (const [err, words] of [
      [
        new ApiProblem({ status: 403, code: "insufficient_role" }),
        "Only an admin or an owner can switch an endpoint on or off. Nothing was changed.",
      ],
      [
        new TypeError("network"),
        "No clear answer arrived; the list below was read again and shows what holds now.",
      ],
    ] as const) {
      const set = vi.fn(() => Promise.reject(err));
      const { api, listWebhookEndpoints } = fake(set);
      render(<WebhookEndpoints api={api} />);
      await screen.findByText("hooks.blog-a.example");
      await act(async () => {
        fireEvent.click(off("hooks.blog-a.example"));
        await Promise.resolve();
      });
      expect(await screen.findByText(words)).toBeTruthy();
      expect(listWebhookEndpoints).toHaveBeenCalledTimes(2);
      expect(set).toHaveBeenCalledTimes(1);
      cleanup();
    }
  });
});

describe("AC-U6: no claim", () => {
  it("says deliveries can be late, repeated or lost, and claims nothing", async () => {
    render(
      <WebhookEndpoints
        api={{
          listWebhookEndpoints: () => Promise.resolve([]),
          setWebhookEndpointActive: vi.fn(),
          createWebhookEndpoint: vi.fn(),
        }}
      />,
    );
    await screen.findByText("No endpoint yet.");
    const text = document.body.textContent;
    expect(text).toContain("late, twice or not at all");
    expect(text).toContain("webhook-id");
    expect(text).not.toMatch(/secure|guarantee|real[ -]time/i);
  });
});
