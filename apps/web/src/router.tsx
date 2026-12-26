/**
 * The dashboard's routes are a handful of paths, so the History API is enough (no router
 * dependency). The path is navigation state only: the API checks access on every request
 * (ADR-002).
 */
import { type MouseEvent, type ReactNode, useSyncExternalStore } from "react";

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("popstate", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("popstate", listener);
  };
}

/**
 * A page that holds something it cannot show again (a webhook's signing secret) asks before a link
 * takes the person away: the check returns true to leave. One at a time; `null` clears it. The
 * browser's own back button and a closed tab are not covered here (a `beforeunload` covers the tab).
 */
let leaveCheck: (() => boolean) | null = null;
export function setLeaveCheck(check: (() => boolean) | null): void {
  leaveCheck = check;
}

/** `replace` leaves no history entry behind (the sign-in callback, a page that no longer applies). */
/**
 * How the address last changed (web-v3, C12 8102775507): a new page lands at its top, and Back or
 * Forward goes to where that entry was left. Each entry keeps its scroll position in its state.
 */
let lastMove: "push" | "replace" | "pop" = "push";
if (typeof window !== "undefined")
  window.addEventListener("popstate", () => {
    lastMove = "pop";
  });

/** The last move, and for a step back or forward the scroll position its entry was left at. */
export function lastMoveOf(): { kind: "push" | "replace" | "pop"; scrollY: number } {
  const state: unknown = window.history.state;
  const y =
    typeof state === "object" && state !== null ? (state as { scrollY?: unknown }).scrollY : 0;
  return { kind: lastMove, scrollY: typeof y === "number" ? y : 0 };
}

export function navigate(path: string, { replace = false }: { replace?: boolean } = {}): void {
  if (replace) {
    lastMove = "replace";
    window.history.replaceState(null, "", path);
  }
  // Each pushed entry remembers the path it was pushed from, so a "back to …" link can step back
  // instead of stacking a new entry (walk 6, W6-3).
  else if (path !== window.location.pathname) {
    lastMove = "push";
    // The entry left behind keeps where it was scrolled to, for Back.
    const here: unknown = window.history.state;
    window.history.replaceState(
      { ...(typeof here === "object" && here !== null ? here : {}), scrollY: window.scrollY },
      "",
    );
    window.history.pushState({ from: window.location.pathname }, "", path);
  }
  for (const listener of listeners) listener();
}

/**
 * Called when a link is pointed at, focused or pressed, before its click (C12's slowness item 3):
 * App fetches the page's code and starts its reads, so the page is often ready when the click
 * lands. One at a time; `null` clears it.
 */
let prefetcher: ((path: string) => void) | null = null;
export function setPrefetcher(fn: ((path: string) => void) | null): void {
  prefetcher = fn;
}
export function prefetch(path: string): void {
  prefetcher?.(path);
}
/** The props that start a link's prefetch: pointer over, keyboard focus and the press itself. */
export function prefetchProps(path: string): {
  onPointerEnter: () => void;
  onPointerDown: () => void;
  onFocus: () => void;
} {
  const run = () => {
    prefetch(path);
  };
  return { onPointerEnter: run, onPointerDown: run, onFocus: run };
}

/** An in-app move that asks the page's leave check first, as a Link's click does. */
export function go(path: string): void {
  if (leaveCheck !== null && !leaveCheck()) return;
  navigate(path);
}

/**
 * A "back to <path>" move: when this entry was pushed from that very path, it is a step back in
 * history, so browser Back afterwards leaves the page rather than returning here. Otherwise (opened
 * from a link, a reload, another page) it is an ordinary move.
 */
export function goBackTo(path: string): void {
  const state: unknown = window.history.state;
  const from =
    typeof state === "object" && state !== null ? (state as { from?: unknown }).from : undefined;
  // Decide the branch first, then ask the leave check once (C7 S1 on #2086).
  if (from === path) {
    if (leaveCheck === null || leaveCheck()) window.history.back();
    return;
  }
  go(path);
}

export function usePath(): string {
  return useSyncExternalStore(subscribe, () => window.location.pathname);
}

/** The address's query ("?status=unknown"), for a filter that lives in the URL. */
export function useSearch(): string {
  return useSyncExternalStore(subscribe, () => window.location.search);
}

/** `current={false}` for a link that is not navigation (the app's name), so only one link is marked. */
export function Link({
  to,
  children,
  current = true,
  className,
  rowLink = false,
  back = false,
}: {
  to: string;
  children: ReactNode;
  current?: boolean;
  /** "go" for a link that stands on its own (styles.css: a 44px touch target). */
  className?: string;
  /** The one link of a list row, stretched over the row so the whole row opens it (styles.css). */
  rowLink?: boolean;
  /** A "back to …" link: steps back in history when this entry was pushed from `to` (goBackTo). */
  back?: boolean;
}) {
  const here = usePath() === to && current;
  function onClick(e: MouseEvent) {
    // Let the browser handle "open in a new tab" and the like.
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (back) goBackTo(to);
    else go(to);
  }
  return (
    <a
      href={to}
      onClick={onClick}
      {...prefetchProps(to)}
      {...(className !== undefined ? { className } : {})}
      {...(rowLink ? { "data-row-link": "" } : {})}
      {...(here ? { "aria-current": "page" as const } : {})}
    >
      {children}
    </a>
  );
}
