import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { Root } from "../src/Root.js";

/**
 * `/anchors` calls ADR-035 §6.1's `planned` route, so, like `/numbers`, it is mounted only under its
 * build flag: off, it is the signed-in app and no public route is asked; on, it reads the roots
 * and never the session.
 */
afterEach(cleanup);

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function open(publicAnchors: boolean) {
  window.history.replaceState(null, "", "/anchors");
  const calls: string[] = [];
  const client = createApiClient(
    (url) => {
      const key = url instanceof Request ? url.url : url.toString();
      calls.push(key);
      if (key.startsWith("/public/anchors")) return Promise.resolve(json(200, { periods: [] }));
      if (key === "/v1/session") return Promise.resolve(json(401, { code: "unauthorized" }));
      return Promise.reject(new TypeError("network"));
    },
    () => "",
  );
  render(
    <Root
      client={client}
      humanCheck={() => Promise.reject(new Error("not used"))}
      publicPages={{ publicMetrics: false, planReservations: false, publicAnchors }}
    />,
  );
  return calls;
}

describe("/anchors behind VITE_PUBLIC_ANCHORS", () => {
  it("flag off: the signed-in app, and no public route is asked", async () => {
    const calls = open(false);
    await screen.findByLabelText("E-mail");
    expect(calls.filter((c) => c.startsWith("/public/"))).toEqual([]);
    expect(screen.queryByRole("heading", { name: "Public roots" })).toBeNull();
  });

  it("flag on: the page, its tab title, the roots asked and never the session", async () => {
    const calls = open(true);
    await screen.findByText("No root has been made yet.");
    expect(screen.getByRole("heading", { name: "Public roots", level: 1 })).toBeTruthy();
    await waitFor(() => {
      expect(document.title).toBe("Public roots · Levyrail");
    });
    expect(calls).toEqual(["/public/anchors?limit=30"]);
  });
});
