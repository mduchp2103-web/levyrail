import { inspect } from "node:util";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../src/api.js";
import { ConfirmRoute } from "../src/ConfirmPage.js";

/**
 * Attack cases for a second `/confirm` link opened in the same tab (the page takes the new token
 * when only the fragment changes). What the first link left behind must never reach the second:
 * not a late answer, not a "Confirmed." line, not a busy button, not its token in a request.
 */
const A = "aaaaaaaaaaaaaaaaaaaaaa";
const B = "bbbbbbbbbbbbbbbbbbbbbb";
const C = "cccccccccccccccccccccc";
const VIEW = "/public/confirmations/view";
const CONFIRM = "/public/confirmations/confirm";
const CONFIRM_BUTTON = { name: "Confirm as the client" };
const NAMES: Record<string, string> = {
  [A]: "North Agency",
  [B]: "South Agency",
  [C]: "East Agency",
};

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  document.title = "Levyrail";
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
const view = (agency: string) => ({
  type: "cms.publish_post",
  verdict: "VERIFIED",
  checks: [{ check: "public_url", result: "pass", checked_at: "2026-12-20T10:00:00.000Z" }],
  signature_status: "signed",
  agency_display_name: agency,
  client_confirmed_version: null,
});
const done = { as: "client", withdrawn: false, confirmed_at: "2026-12-25T10:00:00.000Z" };

interface Asked {
  url: string;
  token: string;
  body: string;
}
/**
 * Every call is kept. A call answers at once, unless its `url token` is held: it then waits
 * until `release("url token")` and answers like the others.
 */
function stack(held: string[] = []) {
  const asked: Asked[] = [];
  const waiting = new Map<string, () => void>();
  const api = createApiClient(
    (url, init) => {
      const u = url instanceof Request ? url.url : url.toString();
      const body = typeof init?.body === "string" ? init.body : "";
      const token = (JSON.parse(body === "" ? "{}" : body) as { token?: string }).token ?? "";
      asked.push({ url: u, token, body });
      const answer = () => {
        const agency = NAMES[token];
        if (agency === undefined) return new Response("{}", { status: 404 });
        return json(u === CONFIRM ? done : view(agency));
      };
      const key = `${u} ${token}`;
      if (!held.includes(key)) return Promise.resolve(answer());
      return new Promise<Response>((resolve) => {
        waiting.set(key, () => {
          resolve(answer());
        });
      });
    },
    () => "",
  );
  return {
    api,
    asked,
    /** Lands a held answer, then lets the page run whatever it does with it (a macrotask). */
    release: async (key: string) => {
      await act(async () => {
        waiting.get(key)?.();
        await new Promise((r) => setTimeout(r, 25));
      });
    },
  };
}

/** What the browser does when a link differs from the address only in its fragment. */
function openInSameTab(token: string) {
  act(() => {
    window.history.replaceState(null, "", `/confirm#${token}`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
}
const asks = (s: ReturnType<typeof stack>) => s.asked.map((a) => `${a.url} ${a.token}`);
const seen = (name: string) => `${name} asks you to confirm this receipt.`;

/** Everywhere the page could have written a token. */
const sinks = () =>
  [
    window.location.href,
    document.title,
    document.body.innerHTML,
    JSON.stringify(window.history.state),
    JSON.stringify(Object.entries(window.localStorage)),
    JSON.stringify(Object.entries(window.sessionStorage)),
    document.cookie,
  ].join("\n");

function mount(held: string[] = [], strict = false) {
  window.history.replaceState(null, "", `/confirm#${A}`);
  const s = stack(held);
  const route = <ConfirmRoute client={s.api} />;
  render(strict ? <StrictMode>{route}</StrictMode> : route);
  return s;
}

describe("/confirm: a second link in the same tab, against what the first left behind", () => {
  it("the late answer of the first link's view is never shown over the second", async () => {
    const s = mount([`${VIEW} ${A}`]);
    openInSameTab(B);
    await screen.findByText(seen("South Agency"));
    await s.release(`${VIEW} ${A}`);
    await waitFor(() => {
      expect(screen.queryByText(/North Agency/)).toBeNull();
    });
    expect(screen.getByText(seen("South Agency"))).toBeTruthy();
    expect(screen.queryByText(seen("North Agency"))).toBeNull();
  });

  it("the late answer of the first link's confirm leaves no 'Confirmed.' line on the second, and its button works", async () => {
    const s = mount([`${CONFIRM} ${A}`]);
    fireEvent.click(await screen.findByRole("button", CONFIRM_BUTTON));
    openInSameTab(B);
    await screen.findByText(seen("South Agency"));
    await s.release(`${CONFIRM} ${A}`);
    await waitFor(() => {
      expect(s.asked.filter((a) => a.url === CONFIRM)).toHaveLength(1);
    });
    expect(screen.queryByText(/^Confirmed\./)).toBeNull();
    // The second link's button is there, is not busy, and sends the second token only.
    const button = screen.getByRole("button", CONFIRM_BUTTON);
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(button.getAttribute("aria-busy")).not.toBe("true");
    fireEvent.click(button);
    await screen.findByText(/^Confirmed\./);
    expect(asks(s)).toEqual([`${VIEW} ${A}`, `${CONFIRM} ${A}`, `${VIEW} ${B}`, `${CONFIRM} ${B}`]);
  });

  it("three links in a row: only the last is on screen, and a press confirms it and nothing else", async () => {
    const s = mount();
    await screen.findByText(seen("North Agency"));
    openInSameTab(B);
    openInSameTab(C);
    await screen.findByText(seen("East Agency"));
    expect(screen.queryByText(/North Agency|South Agency/)).toBeNull();
    fireEvent.click(screen.getByRole("button", CONFIRM_BUTTON));
    await screen.findByText(/^Confirmed\./);
    expect(s.asked.filter((a) => a.url === CONFIRM).map((a) => a.token)).toEqual([C]);
  });

  it("the second link's request has the second token in its body and no token anywhere else", async () => {
    const s = mount();
    await screen.findByText(seen("North Agency"));
    openInSameTab(B);
    await screen.findByText(seen("South Agency"));
    fireEvent.click(screen.getByRole("button", CONFIRM_BUTTON));
    await screen.findByText(/^Confirmed\./);
    for (const a of s.asked) {
      // The path is the path: no token in it, no query, and the body is exactly `{ token }`.
      expect([VIEW, CONFIRM]).toContain(a.url);
      expect(JSON.parse(a.body)).toEqual({ token: a.token });
    }
    // Booleans, so a failure never prints a value.
    for (const t of [A, B])
      expect(sinks().includes(t), `a token in the page: ${t[0] ?? ""}`).toBe(false);
  });

  it("no token reaches the console at a switch, an unusable link or a confirm", async () => {
    const logs: string[] = [];
    for (const k of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, k).mockImplementation(
        (...a: unknown[]) => void logs.push(a.map((x) => inspect(x, { depth: 6 })).join(" ")),
      );
    mount();
    await screen.findByText(seen("North Agency"));
    openInSameTab(B);
    await screen.findByText(seen("South Agency"));
    openInSameTab("zzzz");
    await screen.findByText(/no longer valid/);
    openInSameTab(C);
    fireEvent.click(await screen.findByRole("button", CONFIRM_BUTTON));
    await screen.findByText(/^Confirmed\./);
    for (const t of [A, B, C])
      expect(
        logs.some((l) => l.includes(t)),
        "a token in the console",
      ).toBe(false);
  });

  it("a link that is no token, then the first link again: the first receipt comes back from the server, not from memory", async () => {
    const s = mount();
    await screen.findByText(seen("North Agency"));
    openInSameTab("not-a-token");
    await screen.findByText(/no longer valid/);
    expect(screen.queryByText(/North Agency/)).toBeNull();
    openInSameTab(A);
    await screen.findByText(seen("North Agency"));
    expect(asks(s)).toEqual([`${VIEW} ${A}`, `${VIEW} ${A}`]);
  });

  it("the second link in StrictMode: one receipt, a clean address, a confirm of the second token only", async () => {
    const s = mount([], true);
    await screen.findByText(seen("North Agency"));
    openInSameTab(B);
    await screen.findByText(seen("South Agency"));
    expect(window.location.hash).toBe("");
    fireEvent.click(screen.getByRole("button", CONFIRM_BUTTON));
    await screen.findByText(/^Confirmed\./);
    expect(s.asked.filter((a) => a.url === CONFIRM).map((a) => a.token)).toEqual([B]);
    expect(s.asked.some((a) => a.url === CONFIRM && a.token === A)).toBe(false);
  });

  it("a link of the same tab that the server does not know shows the one unusable line and no receipt", async () => {
    mount();
    await screen.findByText(seen("North Agency"));
    openInSameTab("dddddddddddddddddddddd");
    await screen.findByText(/no longer valid/);
    expect(screen.queryByText(/North Agency/)).toBeNull();
    expect(screen.queryByRole("button", CONFIRM_BUTTON)).toBeNull();
  });
});
