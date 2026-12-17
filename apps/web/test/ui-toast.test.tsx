import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOAST_MS, type ToastInput, ToastProvider, useToast } from "../src/ui/Toast.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const css = readFileSync(join(import.meta.dirname, "..", "src", "ui", "toast.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

let show: (t: ToastInput) => void = () => undefined;
function Grab() {
  show = useToast();
  return null;
}
function setup() {
  render(
    <ToastProvider>
      <Grab />
    </ToastProvider>,
  );
  return screen.getByRole("region", { name: "Notifications" });
}

describe("Toast", () => {
  it("the live region is in the page before any toast, so the first one is heard", () => {
    const region = setup();
    expect(region.querySelector('[aria-live="polite"]')).not.toBeNull();
    expect(region.children).toHaveLength(0);
  });

  it("a confirmation shows, then goes after TOAST_MS", () => {
    const region = setup();
    act(() => {
      show({ tone: "success", title: "Key revoked" });
    });
    expect(within(region).getByText("Key revoked")).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(TOAST_MS - 1);
    });
    expect(within(region).queryByText("Key revoked")).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(within(region).queryByText("Key revoked")).toBeNull();
  });

  it("a second toast does not restart the first one's time", () => {
    const region = setup();
    act(() => {
      show({ title: "First" });
    });
    act(() => {
      vi.advanceTimersByTime(TOAST_MS - 100);
    });
    act(() => {
      show({ title: "Second" });
    });
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(within(region).queryByText("First")).toBeNull();
    expect(within(region).queryByText("Second")).not.toBeNull();
  });

  it("a danger toast is an alert and stays until closed (WCAG 2.2.1)", () => {
    const region = setup();
    act(() => {
      show({ tone: "danger", title: "Could not save" });
    });
    act(() => {
      vi.advanceTimersByTime(TOAST_MS * 10);
    });
    const alert = within(region).getByRole("alert");
    expect(within(alert).getByText("Could not save")).not.toBeNull();
    fireEvent.click(within(alert).getByRole("button", { name: "Close: Could not save" }));
    expect(within(region).queryByRole("alert")).toBeNull();
  });

  it("a confirmation is added inside the polite live region, so it is heard", () => {
    const region = setup();
    act(() => {
      show({ tone: "success", title: "Key revoked" });
    });
    const live = region.querySelector('[aria-live="polite"]');
    expect(live).not.toBeNull();
    expect(live?.contains(within(region).getByText("Key revoked"))).toBe(true);
  });

  it("a danger toast is not inside a polite live region, so it is announced once, as an alert", () => {
    const region = setup();
    act(() => {
      show({ tone: "danger", title: "Could not save" });
    });
    const alert = within(region).getByRole("alert");
    expect(alert.closest('[aria-live="polite"]')).toBeNull();
  });

  it("stays while the pointer is on it or the focus is in it", () => {
    const region = setup();
    act(() => {
      show({ title: "Saved" });
    });
    const close = within(region).getByRole("button", { name: "Close: Saved" });
    fireEvent.focus(close);
    act(() => {
      vi.advanceTimersByTime(TOAST_MS * 2);
    });
    expect(within(region).queryByText("Saved")).not.toBeNull();
    fireEvent.blur(close);
    act(() => {
      vi.advanceTimersByTime(TOAST_MS);
    });
    expect(within(region).queryByText("Saved")).toBeNull();
  });

  it("shows at most three, the newest", () => {
    const region = setup();
    act(() => {
      for (const n of ["1", "2", "3", "4"]) show({ tone: "danger", title: n });
    });
    expect(
      within(region)
        .getAllByRole("alert")
        .map((a) => a.textContent.slice(0, 1)),
    ).toEqual(["2", "3", "4"]);
  });

  it("useToast outside a provider says what is missing", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => render(<Grab />)).toThrow(/ToastProvider/);
  });
});

describe("toast.css", () => {
  it("reads tokens only: no raw colour", () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  });

  it("animates transform and opacity only, and not at all under reduced motion", () => {
    for (const m of css.matchAll(/@keyframes[^{]+\{([\s\S]*?)\n\}/g))
      for (const p of (m[1] ?? "").matchAll(/([a-z-]+)\s*:/g))
        expect(p[1]).toMatch(/^(transform|opacity)$/);
    expect(css.slice(css.indexOf("prefers-reduced-motion"))).toMatch(
      /\.lr-toast\.lr-toast\s*\{\s*animation:\s*none/,
    );
  });

  it("outranks styles.css's global [role=alert] and button rules (two classes)", () => {
    for (const sel of [
      ".lr-toast.lr-toast {",
      ".lr-toast.lr-toast--danger {",
      ".lr-toast-close.lr-toast-close {",
    ])
      expect(css).toContain(sel);
  });
});
