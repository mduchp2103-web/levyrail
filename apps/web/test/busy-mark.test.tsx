// The logo of a slow page (#278 7627994504): shown only once reads have lasted 300 ms, then kept
// at least 1 s so it does not flash; a fast page gets no wait. It is a picture (aria-hidden); the
// "Loading…" status of each page still speaks. Two workspaces' pages read at once count as one.
import { act, cleanup, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BusyMark } from "../src/busy.js";
import { Loading } from "../src/PageState.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

let setLoading: Record<string, (on: boolean) => void> = {};
function Page({ name }: { name: string }) {
  const [loading, set] = useState(true);
  setLoading[name] = set;
  return <section aria-label={name}>{loading ? <Loading /> : <p>{name} ready</p>}</section>;
}
const mark = () => screen.queryByTestId("busy-mark");
const wait = (ms: number) => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};
const done = (name: string) => {
  act(() => {
    setLoading[name]?.(false);
  });
};

describe("the logo of a slow page", () => {
  beforeEach(() => {
    setLoading = {};
  });

  it("a page that answers within 300 ms never shows it", () => {
    render(
      <>
        <Page name="workspace a" />
        <BusyMark />
      </>,
    );
    wait(299);
    expect(mark()).toBeNull();
    done("workspace a");
    wait(2000);
    expect(mark()).toBeNull();
  });

  it("appears at 300 ms, as a picture only, while the status still says Loading", () => {
    render(
      <>
        <Page name="workspace a" />
        <BusyMark />
      </>,
    );
    wait(300);
    expect(mark()?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByRole("status").textContent).toBe("Loading…");
  });

  it("once shown, stays at least 1 s after it appeared, then goes", () => {
    render(
      <>
        <Page name="workspace a" />
        <BusyMark />
      </>,
    );
    wait(300);
    wait(100);
    done("workspace a"); // the answer came 100 ms after the logo
    wait(899);
    expect(mark()).not.toBeNull();
    wait(1);
    expect(mark()).toBeNull();
  });

  it("a long read keeps it until the answer, with no extra wait after 1 s", () => {
    render(
      <>
        <Page name="workspace a" />
        <BusyMark />
      </>,
    );
    wait(3000);
    expect(mark()).not.toBeNull();
    done("workspace a");
    wait(0);
    expect(mark()).toBeNull();
  });

  it("stays while any read is still going on (two pages)", () => {
    render(
      <>
        <Page name="workspace a" />
        <Page name="workspace b" />
        <BusyMark />
      </>,
    );
    wait(1500);
    done("workspace a");
    wait(500);
    expect(mark()).not.toBeNull();
    done("workspace b");
    wait(0);
    expect(mark()).toBeNull();
  });
});

describe("the slow-page logo's rules", () => {
  const css = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"),
    "utf8",
  ).replace(/\/\*[\s\S]*?\*\//g, "");

  it("sits over the page in a corner and takes no click, so nothing moves", () => {
    const mark = /\n\.busy-mark \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(mark).toMatch(/position: fixed;/);
    expect(mark).toMatch(/pointer-events: none;/);
  });

  it("with reduced motion the rails stand still", () => {
    const reduced = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/g)]
      .map((m) => m[1] ?? "")
      .join("\n");
    expect(reduced).toMatch(/\.busy-mark \.rails path \{\s*animation: none;/);
  });
});
