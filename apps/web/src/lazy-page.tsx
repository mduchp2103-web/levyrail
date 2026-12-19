import { Component, type ComponentType, type ReactNode } from "react";
import { LoadFailed } from "./PageState.js";

/**
 * A page whose code is fetched the first time it is shown, so the first screen of the dashboard
 * does not wait for the code of every other page (mobile load, PR 2 after #1511).
 *
 * Unlike `React.lazy`, a page whose code is already here renders at once: `preload()` (called
 * when the browser is idle after the first page) fetches it, and the next visit to that page
 * shows no "Loading" line in between. A failed fetch is kept and shown (`PageLoadError`), not
 * fetched again on every render; only a later `preload()` (the idle one, or a reload) tries again.
 */
/** The code of a page could not be fetched (as opposed to a page that fails while it renders). */
export class PageLoadError extends Error {
  override readonly name = "PageLoadError";
}

export interface LazyPage<P extends object> {
  (props: P): ReactNode;
  preload: () => Promise<unknown>;
}

export function lazyPage<P extends object>(load: () => Promise<ComponentType<P>>): LazyPage<P> {
  let loaded: ComponentType<P> | undefined;
  let pending: Promise<ComponentType<P>> | undefined;
  // The last fetch failed: the page shows it (PageBoundary) instead of fetching again on every
  // render. A later `preload()` (the idle one, or a reload) tries once more.
  let failed: { error: unknown } | undefined;
  const preload = (): Promise<ComponentType<P>> =>
    (pending ??= ((failed = undefined), load()).then(
      (page) => (loaded = page),
      (cause: unknown) => {
        pending = undefined;
        const error = new PageLoadError("The page's code could not be fetched", { cause });
        failed = { error };
        throw error;
      },
    ));
  function Page(props: P): ReactNode {
    if (loaded === undefined) {
      if (failed !== undefined) throw failed.error;
      // Not yet here: suspend on the fetch, as React.lazy does inside (the nearest Suspense shows
      // "Loading the page…").
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- Suspense takes a promise
      throw preload();
    }
    const Shown = loaded;
    return <Shown {...props} />;
  }
  return Object.assign(Page, { preload });
}

/** Fetches the code of these pages once the browser is idle; a failure is left to the visit. */
export function preloadWhenIdle(pages: readonly { preload: () => Promise<unknown> }[]): () => void {
  const run = (): void => {
    for (const page of pages) page.preload().catch(() => undefined);
  };
  // Safari has no requestIdleCallback.
  const idle = (window as Partial<Window>).requestIdleCallback;
  if (idle !== undefined) {
    const id = idle.call(window, run, { timeout: 3000 });
    return () => {
      window.cancelIdleCallback(id);
    };
  }
  const id = window.setTimeout(run, 1000);
  return () => {
    window.clearTimeout(id);
  };
}

/**
 * A page that could not be shown keeps the menu and offers a reload, rather than a blank screen.
 * Its code could not be fetched (offline, or a release replaced the files this tab was opened
 * with): the connection is named. Any other error is a fault of the page: no blame on the
 * connection (C9 S1 on #1820). Keyed by path where it is used, so another page starts clean.
 */
export class PageBoundary extends Component<
  { children: ReactNode },
  { failed: "load" | "page" | null }
> {
  override state: { failed: "load" | "page" | null } = { failed: null };

  static getDerivedStateFromError(error: unknown): { failed: "load" | "page" } {
    return { failed: error instanceof PageLoadError ? "load" : "page" };
  }

  override render(): ReactNode {
    const { failed } = this.state;
    if (failed === null) return this.props.children;
    return (
      <>
        <h1>{failed === "load" ? "This page did not load" : "This page could not be shown"}</h1>
        <LoadFailed
          onRetry={() => {
            window.location.reload();
          }}
        >
          {failed === "load"
            ? "Check the connection, then load the page again."
            : "Load the page again."}
        </LoadFailed>
      </>
    );
  }
}
