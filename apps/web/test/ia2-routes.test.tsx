// Dashboard IA v2 route map (levyrail-ops #4 7857355028 §4, 7860429603): every old path redirects
// to its new one as a replace, the query and hash kept; a page that takes something out of the
// address at start-up still finds it at the old path, and it never comes back after the move.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONNECT_ERROR_SENTENCES,
  forgetConnectResult,
  takeConnectResult,
} from "../src/connectors.js";
import { FAKE_NOTICE, createFakeClient } from "../src/dev/fake-client.js";
import { forgetEmailCheckToken, takeEmailCheckToken } from "../src/EmailCheck.js";
import { Root } from "../src/Root.js";
import { isPathOf, redirectFor } from "../src/routes.js";

afterEach(() => {
  cleanup();
  forgetEmailCheckToken();
  forgetConnectResult();
  window.history.replaceState(null, "", "/");
});

const MAP: [string, string][] = [
  ["/", "/overview"],
  ["/policy", "/policies"],
  ["/policy/preview", "/policies/preview"],
  ["/policy/templates", "/policies/templates"],
  ["/budget", "/budgets"],
  ["/verified-rate", "/agents"],
  ["/connectors", "/connections"],
  ["/report", "/reports"],
  ["/keys", "/settings/api-keys"],
  ["/members", "/settings/members"],
  ["/settings/notifications", "/settings/approval-channels"],
  ["/settings/notifications/email", "/settings/approval-channels/email"],
  ["/usage", "/settings/general#usage"],
];

describe("redirectFor", () => {
  it.each(MAP)("%s goes to %s", (from, to) => {
    expect(redirectFor(from, "", "")).toBe(to);
  });

  it("keeps the query and the hash; the old link's hash wins over the target's", () => {
    expect(redirectFor("/connectors", "?connected=notion", "")).toBe(
      "/connections?connected=notion",
    );
    expect(redirectFor("/keys", "?a=1", "#b")).toBe("/settings/api-keys?a=1#b");
    expect(redirectFor("/usage", "?a=1", "")).toBe("/settings/general?a=1#usage");
    expect(redirectFor("/usage", "", "#plan")).toBe("/settings/general#plan");
  });

  it.each([
    "/overview",
    "/approvals",
    "/activity",
    "/start",
    "/install",
    "/wallets",
    "/settings/webhooks",
    "/report/client",
    "/actions/a1",
    "/actions/a1/receipt",
    "/auth/callback",
    "/policies",
    "/settings/api-keys",
    "/keys/",
    "/KEYS",
    "/toString",
    "/constructor",
  ])("%s stays where it is", (path) => {
    expect(redirectFor(path, "?q=1", "#h")).toBeNull();
  });
});

describe("isPathOf", () => {
  it("is the page itself or an old path that leads to it, nothing else", () => {
    expect(isPathOf("/connections", "/connections")).toBe(true);
    expect(isPathOf("/connectors", "/connections")).toBe(true);
    expect(isPathOf("/settings/notifications/email", "/settings/approval-channels/email")).toBe(
      true,
    );
    expect(isPathOf("/settings/notifications", "/settings/approval-channels/email")).toBe(false);
    expect(isPathOf("/usage", "/settings/general")).toBe(true);
    expect(isPathOf("/keys", "/connections")).toBe(false);
    expect(isPathOf("/constructor", "/connections")).toBe(false);
  });
});

describe("start-up readers at the old path", () => {
  it("the e-mail check token of an already sent link is taken at the old path", () => {
    window.history.replaceState(null, "", "/settings/notifications/email#token=tok-old-path");
    expect(takeEmailCheckToken()).toBe("tok-old-path");
    expect(window.location.hash).toBe("");
    expect(window.location.href).not.toContain("tok-old-path");
  });

  it("a connect's return to the old path is read once and its query leaves the address", () => {
    window.history.replaceState(null, "", "/connectors?connected=notion");
    const owner = {};
    expect(takeConnectResult(owner)).not.toBeNull();
    expect(window.location.search).toBe("");
    expect(window.location.pathname).toBe("/connectors");
  });
});

const app = () =>
  render(
    <Root
      client={createFakeClient()}
      notice={FAKE_NOTICE}
      humanCheck={() => Promise.reject(new Error("unused"))}
    />,
  );

describe("in the app", () => {
  it("an old path shows the new page and the address is replaced, query and hash kept", async () => {
    window.history.replaceState(null, "", "/");
    window.history.pushState(null, "", "/keys?from=docs#top");
    const depth = window.history.length;
    app();
    await screen.findByRole("heading", { level: 1, name: "API keys" });
    await waitFor(() => {
      expect(window.location.pathname).toBe("/settings/api-keys");
    });
    expect(window.location.search).toBe("?from=docs");
    expect(window.location.hash).toBe("#top");
    expect(window.history.length).toBe(depth);
    expect(document.title).toBe("API keys · Levyrail");
    expect(screen.getByRole("link", { name: "API keys" }).getAttribute("aria-current")).toBe(
      "page",
    );
  });

  it("/ is the Overview, and Approvals has a path of its own in the navigation", async () => {
    window.history.replaceState(null, "", "/");
    app();
    await screen.findByRole("heading", { level: 1, name: "Overview" });
    await waitFor(() => {
      expect(window.location.pathname).toBe("/overview");
    });
    expect(screen.getByRole("link", { name: "Approvals" }).getAttribute("href")).toBe("/approvals");
  });

  it("a connect's return to the old path is said, and its query does not come back after the move", async () => {
    window.history.replaceState(null, "", "/connectors?error=oauth_failed");
    app();
    await screen.findByRole("heading", { level: 1, name: "Connectors" });
    await waitFor(() => {
      expect(window.location.pathname).toBe("/connections");
    });
    expect(window.location.search).toBe("");
    expect(await screen.findByText(CONNECT_ERROR_SENTENCES.oauth_failed)).toBeTruthy();
  });
});
