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
export function navigate(path: string, { replace = false }: { replace?: boolean } = {}): void {
  if (replace) window.history.replaceState(null, "", path);
  else if (path !== window.location.pathname) window.history.pushState(null, "", path);
  for (const listener of listeners) listener();
}

/** An in-app move that asks the page's leave check first, as a Link's click does. */
export function go(path: string): void {
  if (leaveCheck !== null && !leaveCheck()) return;
  navigate(path);
}

export function usePath(): string {
  return useSyncExternalStore(subscribe, () => window.location.pathname);
}

/** `current={false}` for a link that is not navigation (the app's name), so only one link is marked. */
export function Link({
  to,
  children,
  current = true,
  className,
  rowLink = false,
}: {
  to: string;
  children: ReactNode;
  current?: boolean;
  /** "go" for a link that stands on its own (styles.css: a 44px touch target). */
  className?: string;
  /** The one link of a list row, stretched over the row so the whole row opens it (styles.css). */
  rowLink?: boolean;
}) {
  const here = usePath() === to && current;
  function onClick(e: MouseEvent) {
    // Let the browser handle "open in a new tab" and the like.
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    go(to);
  }
  return (
    <a
      href={to}
      onClick={onClick}
      {...(className !== undefined ? { className } : {})}
      {...(rowLink ? { "data-row-link": "" } : {})}
      {...(here ? { "aria-current": "page" as const } : {})}
    >
      {children}
    </a>
  );
}
