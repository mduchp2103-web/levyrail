import { act, cleanup, render, screen } from "@testing-library/react";
import { Suspense } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FRESH_MS, ReadCache, ReadCacheProvider, useRead } from "../src/read-cache.js";

/**
 * The session's read cache (C12's slowness items 2 and 3): a page seen before draws its kept data
 * at once, a refresh that fails keeps it, and each session has its own cache, so nothing read
 * under one workspace is drawn under another.
 */
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function Page({ read }: { read: () => Promise<string> }) {
  const r = useRead("page", read, { hold: false });
  if (r.kind === "loading") return <p>skeleton</p>;
  if (r.kind === "failed") return <p>failed</p>;
  return <p>{`${r.value}${r.refreshing ? " (refreshing)" : ""}`}</p>;
}

function show(cache: ReadCache, read: () => Promise<string>) {
  return render(
    <ReadCacheProvider cache={cache}>
      <Suspense fallback={<p>held</p>}>
        <Page read={read} />
      </Suspense>
    </ReadCacheProvider>,
  );
}

describe("useRead", () => {
  it("a revisit draws the kept value at once, without a skeleton", async () => {
    const cache = new ReadCache();
    const first = deferred<string>();
    const view = show(cache, () => first.promise);
    expect(screen.getByText("skeleton")).toBeTruthy();
    await act(async () => {
      first.resolve("receipts of workspace a");
      await first.promise;
    });
    expect(screen.getByText("receipts of workspace a")).toBeTruthy();
    view.unmount();
    const again = vi.fn(() => new Promise<string>(() => undefined));
    show(cache, again);
    expect(screen.getByText("receipts of workspace a")).toBeTruthy();
    expect(screen.queryByText("skeleton")).toBeNull();
    expect(again).not.toHaveBeenCalled(); // fresh: not asked again
  });

  it("kept data older than FRESH_MS is drawn, then refreshed under it", async () => {
    let now = 0;
    const cache = new ReadCache(() => now);
    await cache.load("page", () => Promise.resolve("old"));
    now = FRESH_MS + 1;
    const next = deferred<string>();
    show(cache, () => next.promise);
    expect(screen.getByText("old (refreshing)")).toBeTruthy();
    await act(async () => {
      next.resolve("new");
      await next.promise;
    });
    expect(screen.getByText("new")).toBeTruthy();
  });

  it("a refresh that fails keeps the value shown", async () => {
    let now = 0;
    const cache = new ReadCache(() => now);
    await cache.load("page", () => Promise.resolve("kept"));
    now = FRESH_MS + 1;
    const next = deferred<string>();
    show(cache, () => next.promise);
    await act(async () => {
      next.reject(new TypeError("offline"));
      await next.promise.catch(() => undefined);
    });
    expect(screen.getByText("kept")).toBeTruthy();
  });

  it("two sessions, two caches: workspace b never draws what workspace a read", async () => {
    const a = new ReadCache();
    await a.load("page", () => Promise.resolve("receipts of workspace a"));
    const b = new ReadCache();
    show(b, () => new Promise<string>(() => undefined));
    expect(screen.queryByText("receipts of workspace a")).toBeNull();
    expect(screen.getByText("skeleton")).toBeTruthy();
  });

  it("invalidate forgets the key, and an answer that left before it is not stored", async () => {
    const cache = new ReadCache();
    const late = deferred<string>();
    void cache.load("page:1", () => late.promise);
    cache.invalidate("page:");
    late.resolve("stale");
    await late.promise;
    expect(cache.peek("page:1")).toBeUndefined();
  });

  it("a first visit is held (it suspends) for at most HOLD_MS, then shows its skeleton", async () => {
    vi.useFakeTimers();
    const cache = new ReadCache();
    function Held() {
      const r = useRead("held", () => new Promise<string>(() => undefined));
      return <p>{r.kind}</p>;
    }
    render(
      <ReadCacheProvider cache={cache}>
        <Suspense fallback={<p>held</p>}>
          <Held />
        </Suspense>
      </ReadCacheProvider>,
    );
    expect(screen.getByText("held")).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(screen.getByText("loading")).toBeTruthy();
  });

  describe("maxAge 0: a page that decides on what it shows (C8 8102150761)", () => {
    function Decide({ read }: { read: () => Promise<string> }) {
      const r = useRead("approval", read, { hold: false, maxAge: 0 });
      if (r.kind !== "ready") return <p>{r.kind}</p>;
      const state = r.refreshFailed ? "refresh failed" : r.fresh ? "fresh" : "checking";
      return <p>{`${r.value}: ${state}`}</p>;
    }
    const showDecide = (cache: ReadCache, read: () => Promise<string>) =>
      render(
        <ReadCacheProvider cache={cache}>
          <Decide read={read} />
        </ReadCacheProvider>,
      );

    it("a kept copy is drawn as checking until the fresh read lands", async () => {
      const cache = new ReadCache();
      await cache.load("approval", () => Promise.resolve("hash 1"));
      const next = deferred<string>();
      showDecide(cache, () => next.promise);
      expect(screen.getByText("hash 1: checking")).toBeTruthy();
      await act(async () => {
        next.resolve("hash 2");
        await next.promise;
      });
      expect(screen.getByText("hash 2: fresh")).toBeTruthy();
    });

    it("a failed refresh is never fresh", async () => {
      const cache = new ReadCache();
      await cache.load("approval", () => Promise.resolve("hash 1"));
      const next = deferred<string>();
      showDecide(cache, () => next.promise);
      await act(async () => {
        next.reject(new TypeError("network"));
        await next.promise.catch(() => undefined);
      });
      expect(screen.getByText("hash 1: refresh failed")).toBeTruthy();
    });

    it("a first read is fresh once it lands", async () => {
      const cache = new ReadCache();
      const first = deferred<string>();
      showDecide(cache, () => first.promise);
      await act(async () => {
        first.resolve("hash 1");
        await first.promise;
      });
      expect(screen.getByText("hash 1: fresh")).toBeTruthy();
    });
  });

  it("a part rendered on its own (no provider) never holds: its placeholder is drawn at once", () => {
    function Alone() {
      const r = useRead("alone", () => new Promise<string>(() => undefined));
      return <p>{r.kind}</p>;
    }
    render(
      <Suspense fallback={<p>held</p>}>
        <Alone />
      </Suspense>,
    );
    expect(screen.getByText("loading")).toBeTruthy();
    expect(screen.queryByText("held")).toBeNull();
  });
});
