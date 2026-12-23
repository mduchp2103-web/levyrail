// Ctrl+K guards (C9's nits on #1894): no palette over another open modal, and none while an IME
// composition is under way. Two workspaces.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});
afterEach(() => {
  cleanup();
  document.querySelectorAll("dialog[data-other]").forEach((d) => {
    d.remove();
  });
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
async function show(org: string) {
  window.history.replaceState(null, "", "/approvals");
  render(
    <App
      client={createApiClient(
        (url: RequestInfo | URL) =>
          (url instanceof Request ? url.url : url.toString()).endsWith("/v1/session")
            ? Promise.resolve(
                json({
                  user: { id: `u-${org}`, display_name: null, email: `u@${org}.example` },
                  org: { id: `org-${org}`, name: `Client ${org}` },
                  expires_at: "2030-12-01T08:00:00Z",
                  locked: false,
                }),
              )
            : new Promise<Response>(() => undefined),
        () => "__Host-levyrail_csrf=csrf",
      )}
      humanCheck={() => Promise.reject(new Error("unused"))}
    />,
  );
  await screen.findByRole("button", { name: "Sign out" });
  await act(async () => {
    await Promise.resolve();
  });
}
const palette = () => screen.queryByRole("dialog", { name: "Search pages" });

describe.each(["a", "b"])("Ctrl+K guards (workspace %s)", (org) => {
  it("does not open over another open modal, and opens once it is shut", async () => {
    await show(org);
    const other = document.createElement("dialog");
    other.setAttribute("data-other", "");
    other.setAttribute("open", "");
    document.body.append(other);
    act(() => {
      fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    });
    expect(palette()).toBeNull();
    other.removeAttribute("open");
    act(() => {
      fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    });
    expect(palette()).not.toBeNull();
  });

  it("does nothing while an IME composition is under way", async () => {
    await show(org);
    act(() => {
      fireEvent.keyDown(document, { key: "k", ctrlKey: true, isComposing: true });
    });
    expect(palette()).toBeNull();
  });

  it("the same keys still shut the palette itself", async () => {
    await show(org);
    act(() => {
      fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    });
    expect(palette()).not.toBeNull();
    act(() => {
      fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    });
    expect(palette()).toBeNull();
  });
});

describe("the field's look (C12's nit on #1894)", () => {
  it("has no box of its own; focus shows as an accent line under the field", async () => {
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"),
      "utf8",
    );
    expect(css).toMatch(
      /\.lr-palette \.lr-palette-field > \.lr-palette-input \{[^}]*border: 0;[^}]*box-shadow: none;/,
    );
    expect(css).toMatch(
      /\.lr-palette-field:focus-within \{[^}]*box-shadow: inset 0 -2px 0 var\(--lr-color-accent\);/,
    );
  });
});
