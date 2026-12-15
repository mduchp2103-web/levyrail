import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { Root } from "../src/Root.js";

afterEach(cleanup);

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const BELOW = {
  as_of: "2027-03-01T00:00:00Z",
  outcomes_all_time: null,
  outcomes_30d: null,
  organizations_with_verified_action: null,
  chain_verified_payments: null,
  signed_receipts: null,
};

function open(path: string, flags: { publicMetrics: boolean; planReservations: boolean }) {
  window.history.replaceState(null, "", path);
  const calls: string[] = [];
  const client = createApiClient(
    (url) => {
      const key = url instanceof Request ? url.url : url.toString();
      calls.push(key);
      if (key === "/public/metrics") return Promise.resolve(json(200, BELOW));
      if (key === "/v1/session") return Promise.resolve(json(401, { code: "unauthorized" }));
      return Promise.reject(new TypeError("network"));
    },
    () => "",
  );
  render(
    <Root
      client={client}
      humanCheck={() => Promise.reject(new Error("not used"))}
      publicPages={flags}
    />,
  );
  return calls;
}

const OFF = { publicMetrics: false, planReservations: false };
const ON = { publicMetrics: true, planReservations: true };

describe("ADR-022 public pages behind their build flags (planned routes are never called while off)", () => {
  it.each(["/numbers", "/reserve"])(
    "%s with its flag off is the signed-in app, and no public route is asked",
    async (path) => {
      const calls = open(path, OFF);
      await screen.findByLabelText("E-mail");
      expect(calls.filter((c) => c.startsWith("/public/"))).toEqual([]);
      expect(screen.queryByRole("heading", { name: "Levyrail in numbers" })).toBeNull();
      expect(screen.queryByRole("heading", { name: "Reserve a place on a paid plan" })).toBeNull();
    },
  );

  it("/numbers with its flag on reads the numbers and never the session", async () => {
    const calls = open("/numbers", ON);
    await screen.findByRole("heading", { name: "Levyrail in numbers" });
    await screen.findByText(/Not measured yet\./);
    expect(calls).toEqual(["/public/metrics"]);
  });

  it("/reserve with its flag on shows the form and asks nothing on load", () => {
    const calls = open("/reserve", ON);
    expect(screen.getByRole("heading", { name: "Reserve a place on a paid plan" })).toBeTruthy();
    expect(calls).toEqual([]);
  });

  it("one flag does not open the other page", async () => {
    const calls = open("/reserve", { publicMetrics: true, planReservations: false });
    await screen.findByLabelText("E-mail");
    expect(screen.queryByRole("heading", { name: "Reserve a place on a paid plan" })).toBeNull();
    expect(calls).not.toContain("/public/metrics");
  });

  // C7 should-fix on #1414 (WCAG 2.4.2): each outside-facing page names its tab, as /r does.
  it.each([
    ["/numbers", "Levyrail in numbers · Levyrail"],
    ["/reserve", "Reserve a place · Levyrail"],
  ])("%s names its tab", async (path, title) => {
    document.title = "Levyrail";
    open(path, ON);
    await waitFor(() => {
      expect(document.title).toBe(title);
    });
  });

  it("with its flag off, /numbers does not take the public page's title", async () => {
    document.title = "Levyrail";
    open("/numbers", OFF);
    await screen.findByLabelText("E-mail");
    expect(document.title).not.toBe("Levyrail in numbers · Levyrail");
  });
});
