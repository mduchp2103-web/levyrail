// C7's nits on #1310: the slow-page logo is mounted by the real <Root> (not only by a test that
// renders it alone), it is the same drawing as the header's logo, and on a phone it sits at the
// bottom so it does not cover Sign out. The public receipt (/r/…) is for outside readers and may
// carry an agency's own brand: no Levyrail mark there, as with the opening splash (#1309).
import { act, cleanup, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../src/api.js";
import { Logo } from "../src/AuthFrame.js";
import { Root } from "../src/Root.js";

const silent: ApiClient = {
  request: () => new Promise<never>(() => undefined), // never answers
  resetScope: () => undefined,
};
const open = (path: string) => {
  window.history.replaceState(null, "", path);
  render(<Root client={silent} humanCheck={() => Promise.reject(new Error("unused"))} />);
  act(() => {
    vi.advanceTimersByTime(2000);
  });
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.history.replaceState(null, "", "/");
});

describe("the slow-page logo in the real page", () => {
  it("shows while the signed-in app waits on a read", () => {
    open("/");
    expect(screen.getByTestId("busy-mark")).toBeTruthy();
  });

  it("is not on a public receipt, even while it loads", () => {
    open("/r/abc");
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByTestId("busy-mark")).toBeNull();
  });

  it("is the header's logo, its rails running", () => {
    open("/");
    const busy = screen.getByTestId("busy-mark").querySelector("svg");
    const { container } = render(<Logo />);
    const still = container.querySelector("svg");
    const rails = (svg: Element | null | undefined) =>
      [...(svg?.querySelectorAll(".rails path") ?? [])].map((p) => p.getAttribute("d"));
    expect(busy?.getAttribute("class")).toContain("logo");
    expect(rails(busy)).toEqual(rails(still));
    expect(rails(busy)).toHaveLength(2);
    expect(busy?.querySelectorAll(".rails path[pathLength='1']")).toHaveLength(2);
  });
});

describe("on a phone", () => {
  it("sits at the bottom right, off the header's Sign out", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(join(here, "../src/styles.css"), "utf8");
    const phone = [...css.matchAll(/@media \(max-width: 640px\) \{([\s\S]*?)\n\}/g)].map(
      (m) => m[1],
    );
    const rule = phone.map((b) => /\.busy-mark \{([^}]*)\}/.exec(b ?? "")?.[1]).find(Boolean) ?? "";
    expect(rule).toMatch(/top: auto;/);
    expect(rule).toMatch(/bottom: calc\(12px \+ env\(safe-area-inset-bottom\)\);/);
  });
});
