import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { ApiProblem, createApiClient } from "../src/api.js";
import { NotificationSettings } from "../src/NotificationSettings.js";
import {
  type NotificationSettings as Settings,
  type NotificationSettingsInput,
  type NotificationsApi,
  toMicros,
} from "../src/notifications.js";

afterEach(cleanup);

const ID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const ORGS: Record<"a" | "b", Settings> = {
  a: {
    chat_enabled: false,
    chat_ceiling: { amount_micros: "12500000", currency: "EUR" },
    destinations: [
      {
        id: ID(1),
        channel: "email",
        destination: "ops@a.example",
        events: ["kill_switch_on"],
        enabled: true,
      },
    ],
  },
  b: {
    chat_enabled: true,
    chat_ceiling: null,
    destinations: [
      {
        id: ID(2),
        channel: "telegram",
        destination: "555",
        events: ["anomaly_alert"],
        enabled: false,
      },
    ],
  },
};

/** One org's settings server: e-mail destinations must be among the confirmed addresses. */
function fake(org: "a" | "b", change: Partial<NotificationsApi> = {}) {
  let settings = structuredClone(ORGS[org]);
  const confirmed = new Set(["ops@a.example", "new@a.example"]);
  const puts: NotificationSettingsInput[] = [];
  const checks: string[] = [];
  const api: NotificationsApi = {
    getNotificationSettings: () => Promise.resolve(structuredClone(settings)),
    putNotificationSettings: (body) => {
      puts.push(structuredClone(body));
      if (body.destinations.some((d) => d.channel === "email" && !confirmed.has(d.destination)))
        return Promise.reject(new ApiProblem({ status: 400, code: "validation_failed" }));
      settings = { ...body, destinations: body.destinations.map((d, i) => ({ id: ID(i), ...d })) };
      return Promise.resolve(structuredClone(settings));
    },
    createEmailCheck: (email) => {
      checks.push(email);
      return Promise.resolve({ expires_at: "2026-12-09T12:00:00Z" });
    },
    ...change,
  };
  return { api, puts, checks, now: () => settings };
}

const loaded = () => screen.findByRole("button", { name: "Save" });
const save = () => {
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
};
const type = (label: string, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};

describe("notification settings (api-spec §4.15, F2 §5)", () => {
  it("shows the settings of the signed-in org only, the limit as a decimal", async () => {
    render(<NotificationSettings api={fake("a").api} />);
    await loaded();
    expect(screen.getByLabelText<HTMLInputElement>("Amount").value).toBe("12.50");
    expect(screen.getByLabelText<HTMLInputElement>("Currency").value).toBe("EUR");
    expect(screen.getByText("E-mail ops@a.example")).toBeTruthy();
    expect(document.body.textContent).not.toContain("555");
    cleanup();
    render(<NotificationSettings api={fake("b").api} />);
    await loaded();
    expect(screen.getByText("Telegram chat 555")).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>("Amount").value).toBe("");
    expect(document.body.textContent).not.toContain("ops@a.example");
  });

  it("says what chat messages hold and that the limit checks the declared estimate only", async () => {
    render(<NotificationSettings api={fake("a").api} />);
    await loaded();
    expect(document.body.textContent).toContain("Off by default; while it is off, nothing is sent");
    expect(document.body.textContent).toContain("It never shows a token");
    expect(document.body.textContent).toContain(
      "checks the estimate the agent declares, not the money actually moved",
    );
  });

  it("saves the whole object once, the limit as micro-units of one currency", async () => {
    const { api, puts } = fake("a");
    render(<NotificationSettings api={api} />);
    await loaded();
    fireEvent.click(screen.getByLabelText(/Send approval requests/));
    type("Amount", " 0.000001 ");
    type("Currency", "usd");
    fireEvent.click(screen.getByLabelText("Unusual activity to ops@a.example"));
    save();
    await screen.findByText("Saved.");
    expect(puts).toEqual([
      {
        chat_enabled: true,
        chat_ceiling: { amount_micros: "1", currency: "USD" },
        destinations: [
          {
            channel: "email",
            destination: "ops@a.example",
            events: ["anomaly_alert", "kill_switch_on"],
            enabled: true,
          },
        ],
      },
    ]);
  });

  it("an empty amount is no limit; removing a destination sends it no more", async () => {
    const { api, puts } = fake("a");
    render(<NotificationSettings api={api} />);
    await loaded();
    type("Amount", "");
    fireEvent.click(screen.getByRole("button", { name: "Remove ops@a.example" }));
    expect(screen.getByText("No destinations yet.")).toBeTruthy();
    save();
    await screen.findByText("Saved.");
    expect(puts).toEqual([{ chat_enabled: false, chat_ceiling: null, destinations: [] }]);
  });

  it.each([
    ["1.1234567", "EUR"],
    ["-1", "EUR"],
    ["1e3", "EUR"],
    ["9223372036854.775808", "EUR"],
    ["10", ""],
    ["10", "EU"],
  ])("a limit of %j %j is refused before anything is sent", async (amount, currency) => {
    const { api, puts } = fake("a");
    render(<NotificationSettings api={api} />);
    await loaded();
    type("Amount", amount);
    type("Currency", currency);
    save();
    expect((await screen.findByRole("alert")).textContent).toContain("three-letter currency");
    expect(puts).toEqual([]);
  });

  it("micro-units are exact, up to a signed 64-bit integer", () => {
    expect(toMicros("9223372036854.775807")).toBe("9223372036854775807");
    expect(toMicros("9223372036854.775808")).toBeNull();
    expect(toMicros("0")).toBe("0");
    expect(toMicros("12.5")).toBe("12500000");
    expect(toMicros("1.")).toBeNull();
  });

  it("a destination with no alert left is not sent", async () => {
    const { api, puts } = fake("a");
    render(<NotificationSettings api={api} />);
    await loaded();
    fireEvent.click(screen.getByLabelText("Kill switch turned on to ops@a.example"));
    save();
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Each destination needs at least one alert.",
    );
    expect(puts).toEqual([]);
  });

  it("an address not confirmed yet is refused by the API; the edits stay on the page", async () => {
    const { api, puts, now } = fake("a");
    render(<NotificationSettings api={api} />);
    await loaded();
    type("Address", "stranger@x.example");
    fireEvent.click(screen.getByRole("button", { name: "Add as destination" }));
    save();
    expect((await screen.findByRole("alert")).textContent).toContain(
      "an e-mail address must be confirmed first",
    );
    expect(puts).toHaveLength(1);
    expect(now()).toEqual(ORGS.a);
    expect(screen.getByText("E-mail stranger@x.example")).toBeTruthy();
  });

  it("a save whose answer is lost is not sent again; the page shows what the server has", async () => {
    const real = fake("a");
    const { api, puts } = fake("a", {
      putNotificationSettings: async (body) => {
        await real.api.putNotificationSettings(body);
        throw new TypeError("network");
      },
    });
    render(<NotificationSettings api={api} />);
    await loaded();
    fireEvent.click(screen.getByLabelText(/Send approval requests/));
    save();
    expect((await screen.findByRole("alert")).textContent).toContain("may or may not be saved");
    expect(real.puts).toHaveLength(1);
    expect(puts).toHaveLength(0);
    // The reload is of this page's own server, where nothing was written.
    expect(screen.getByLabelText<HTMLInputElement>(/Send approval requests/).checked).toBe(false);
  });

  it("an address is added once, whatever its case", async () => {
    render(<NotificationSettings api={fake("a").api} />);
    await loaded();
    type("Address", "OPS@A.example");
    fireEvent.click(screen.getByRole("button", { name: "Add as destination" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This address is a destination already.",
    );
    expect(screen.getAllByRole("row")).toHaveLength(2);
  });

  it("sends one confirmation link to the trimmed address and says how it is used", async () => {
    const { api, checks } = fake("a");
    render(<NotificationSettings api={api} />);
    await loaded();
    type("Address", " new@a.example ");
    fireEvent.click(screen.getByRole("button", { name: "Send a confirmation link" }));
    expect((await screen.findByText(/A link was sent to new@a.example/)).textContent).toContain(
      "must be signed in to this workspace",
    );
    expect(checks).toEqual(["new@a.example"]);
  });

  it.each([
    [new ApiProblem({ status: 409, code: "too_many_open_checks" }), "three links waiting"],
    [new ApiProblem({ status: 429, code: "rate_limited" }), "Too many links"],
    [new ApiProblem({ status: 404, code: "not_found" }), "not available yet"],
    [new ApiProblem({ status: 400, code: "validation_failed" }), "not a valid e-mail"],
    [new ApiProblem({ status: 503, code: "service_unavailable" }), "a link may have been sent"],
    [new TypeError("network"), "a link may have been sent"],
  ])("a link that was not confirmed sent says so (%s)", async (err, text) => {
    const calls: string[] = [];
    const { api } = fake("a", {
      createEmailCheck: (email) => {
        calls.push(email);
        return Promise.reject(err);
      },
    });
    render(<NotificationSettings api={api} />);
    await loaded();
    type("Address", "new@a.example");
    fireEvent.click(screen.getByRole("button", { name: "Send a confirmation link" }));
    expect((await screen.findByRole("alert")).textContent).toContain(text);
    expect(calls).toHaveLength(1);
  });

  it("a failed load offers to try again", async () => {
    let fail = true;
    const { api } = fake("a", {
      getNotificationSettings: () =>
        fail ? Promise.reject(new TypeError("network")) : Promise.resolve(ORGS.a),
    });
    render(<NotificationSettings api={api} />);
    await screen.findByText(/Could not load the notification settings/);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await loaded();
  });

  it("is reached from the navigation, over the real client", async () => {
    window.history.replaceState(null, "", "/keys");
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    const seen: string[] = [];
    const client = createApiClient(
      (url) => {
        const path = typeof url === "string" ? url : "";
        seen.push(path);
        if (path === "/v1/session")
          return Promise.resolve(
            json({
              user: { id: "u-a", display_name: "Anna", email: "anna@a.example" },
              org: { id: "org-a", name: "Client A" },
              expires_at: "2026-12-01T08:00:00Z",
              locked: false,
            }),
          );
        if (path === "/v1/notifications/settings") return Promise.resolve(json(ORGS.a));
        return Promise.reject(new TypeError("not in this test"));
      },
      () => "",
    );
    render(<App client={client} humanCheck={() => Promise.reject(new Error("unused"))} />);
    fireEvent.click(await screen.findByRole("link", { name: "Notifications" }));
    await screen.findByRole("heading", { level: 1, name: "Notifications" });
    await waitFor(() => {
      expect(screen.getByText("E-mail ops@a.example")).toBeTruthy();
    });
    expect(window.location.pathname).toBe("/settings/notifications");
    expect(seen).toContain("/v1/notifications/settings");
  });
});
