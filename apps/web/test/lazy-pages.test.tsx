import { act, cleanup, render, screen } from "@testing-library/react";
import { Suspense } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { lazyPage, PageBoundary, preloadWhenIdle } from "../src/lazy-page.js";

// Mobile load, PR 2: the pages after the first screen come in their own files.

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const Hello = ({ who }: { who: string }) => <h1>Hello {who}</h1>;

function shown(node: React.ReactNode) {
  return render(
    <PageBoundary>
      <Suspense fallback={<p>Loading the page…</p>}>{node}</Suspense>
    </PageBoundary>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("lazyPage", () => {
  it.each(["workspace a", "workspace b"])(
    "%s: shows the loading line until the code is here, then the page with its props",
    async (who) => {
      const code = deferred<typeof Hello>();
      const Page = lazyPage(() => code.promise);
      shown(<Page who={who} />);
      expect(screen.getByText("Loading the page…")).toBeTruthy();
      await act(async () => {
        code.resolve(Hello);
        await code.promise;
      });
      expect(screen.getByRole("heading", { name: `Hello ${who}` })).toBeTruthy();
      expect(screen.queryByText("Loading the page…")).toBeNull();
    },
  );

  it("a page fetched ahead renders at once, without the loading line", async () => {
    const load = vi.fn(() => Promise.resolve(Hello));
    const Page = lazyPage(load);
    await Page.preload();
    shown(<Page who="a" />);
    expect(screen.getByRole("heading", { name: "Hello a" })).toBeTruthy();
    expect(screen.queryByText("Loading the page…")).toBeNull();
    await Page.preload();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("a failed fetch shows that the page did not load, and the next try fetches again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const load = vi
      .fn<() => Promise<typeof Hello>>()
      .mockRejectedValueOnce(new Error("chunk gone"))
      .mockResolvedValueOnce(Hello);
    const Page = lazyPage(load);
    shown(<Page who="a" />);
    expect(
      await screen.findByRole("heading", { level: 1, name: "This page did not load" }),
    ).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Check the connection");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    await Page.preload();
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe("PageBoundary", () => {
  it("a page that fails while it renders does not blame the connection (C9 S1 on #1820)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const Broken = (): React.ReactNode => {
      throw new Error("a bug in the page");
    };
    const Page = lazyPage(() => Promise.resolve(Broken));
    await Page.preload();
    shown(<Page />);
    expect(
      screen.getByRole("heading", { level: 1, name: "This page could not be shown" }),
    ).toBeTruthy();
    expect(screen.getByRole("alert").textContent).not.toContain("connection");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("This page did not load")).toBeNull();
  });
});

describe("preloadWhenIdle", () => {
  it("fetches every page once the browser is idle, and not after a cleanup", () => {
    vi.useFakeTimers();
    const idle = vi.fn((cb: () => void) => window.setTimeout(cb, 50));
    const cancel = vi.fn((id: number) => {
      window.clearTimeout(id);
    });
    vi.stubGlobal("requestIdleCallback", idle);
    vi.stubGlobal("cancelIdleCallback", cancel);
    const a = { preload: vi.fn(() => Promise.resolve()) };
    const b = { preload: vi.fn(() => Promise.reject(new Error("offline"))) };
    preloadWhenIdle([a, b]);
    expect(a.preload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(50);
    expect(a.preload).toHaveBeenCalledTimes(1);
    expect(b.preload).toHaveBeenCalledTimes(1);

    const c = { preload: vi.fn(() => Promise.resolve()) };
    const stop = preloadWhenIdle([c]);
    stop();
    vi.advanceTimersByTime(5000);
    expect(c.preload).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it("without requestIdleCallback (Safari) it waits a second instead", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    const a = { preload: vi.fn(() => Promise.resolve()) };
    preloadWhenIdle([a]);
    vi.advanceTimersByTime(999);
    expect(a.preload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(a.preload).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});
