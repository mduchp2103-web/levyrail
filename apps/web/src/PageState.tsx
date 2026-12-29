import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { ApiProblem } from "./api.js";
import { useReading } from "./busy.js";
import { Icon } from "./ui/Icon.js";
import { refocus } from "./focus.js";

/**
 * The states every page shows the same way (UX pass, 9/12): a read in progress, a read that did
 * not succeed. A failed read says what is not known and offers to
 * read again: a read changes nothing, so trying it again is always safe — a 503 from the time
 * budget included (unlike a write, whose outcome is then unknown; see WalletEditor).
 */

/*
 * Keyboard focus after "Try again" (WCAG 2.4.3). The button goes away when the page reads again,
 * so the browser drops the focus to <body>. A press remembers its alert (`origin`), the element
 * around it (`place`) and a generation. Only a Loading or LoadFailed shown in `place` after the
 * press belongs to this retry: another read under the same parent (AnomalyAlerts' alerts and
 * settings) neither holds it up nor takes the focus. Once the pressed alert is gone and no such
 * Loading is shown, the focus goes to the new alert if the read failed again, else to the page's
 * heading. It moves only if the focus was lost (`refocus`), and only after React has committed
 * (passive effects), never from the request. While the pressed alert is still shown (a retry
 * that keeps it, like ChatAccounts' reload), nothing moves: the focus never goes back to it.
 */
const loadingShown = new Map<HTMLElement, number>(); // element → generation when it was shown
const failedShown = new Map<HTMLElement, number>();
let generation = 0;
let retried: { place: HTMLElement; origin: HTMLElement; gen: number } | null = null;

/** A state shown in `place` since the press of generation `gen`. */
const shownSince = (shown: Map<HTMLElement, number>, place: HTMLElement, gen: number) =>
  [...shown].find(([el, g]) => g >= gen && el.isConnected && place.contains(el))?.[0];

/** The nearest h1 around `place`. Assumes one h1 per screen, which every screen has. */
function heading(place: HTMLElement): HTMLElement | null {
  for (let el: HTMLElement | null = place; el !== null; el = el.parentElement) {
    const h1 = el.querySelector("h1");
    if (h1 !== null) return h1;
  }
  return null;
}

/**
 * A heading or an alert takes the focus only from script, not from Tab. The tabindex=-1 stays on
 * it afterwards, as on the h2 of UsageAndSwitch's kill switch.
 */
function focusTarget(el: HTMLElement | null | undefined) {
  if (el !== null && el !== undefined && !el.hasAttribute("tabindex")) el.tabIndex = -1;
  return el;
}

function settleRetry(): void {
  const r = retried;
  if (r === null) return;
  if (!r.place.isConnected) {
    retried = null;
    return;
  }
  if (r.origin.isConnected) return; // the pressed alert is still shown: nothing to move yet
  if (shownSince(loadingShown, r.place, r.gen) !== undefined) return; // still reading
  retried = null;
  const failedAgain = shownSince(failedShown, r.place, r.gen);
  refocus(focusTarget(failedAgain ?? heading(r.place)));
}

/**
 * Registers a shown state during the commit (layout effects), so that every passive effect after
 * it sees the whole new page; when the state comes or goes, a pending retry may have settled.
 */
function useShown(shown: Map<HTMLElement, number>) {
  const ref = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    shown.set(el, generation);
    return () => {
      shown.delete(el);
    };
  }, [shown]);
  useEffect(() => {
    settleRetry();
    return settleRetry;
  }, []);
  return ref;
}

export function Loading({ children = "Loading…" }: { children?: ReactNode }) {
  const ref = useShown(loadingShown);
  useReading(); // the logo of a slow page (busy.tsx)
  return (
    <p role="status" ref={ref}>
      {children}
    </p>
  );
}

/**
 * A first visit to a page whose code or first reads are not in yet (web-v3, C12 nit 4): the
 * page's frame at its final size (a title, a line, two blocks), so nothing moves when it lands.
 * The words stay for a screen reader, in the same status line as `Loading`.
 */
export function PageSkeleton({ children = "Loading the page…" }: { children?: ReactNode }) {
  const ref = useShown(loadingShown);
  useReading();
  return (
    <div className="page-skeleton">
      <p role="status" ref={ref} className="lr-visually-hidden">
        {children}
      </p>
      <div aria-hidden="true">
        <span className="lr-skeleton lr-skeleton--title page-skeleton-title" />
        <span className="lr-skeleton lr-skeleton--text page-skeleton-line" />
        <span className="lr-skeleton lr-skeleton--block page-skeleton-block" />
        <span className="lr-skeleton lr-skeleton--block page-skeleton-block" />
      </div>
    </div>
  );
}

/** Whether the browser says it is offline, kept current by its `online` and `offline` events. */
function onConnection(change: () => void): () => void {
  window.addEventListener("online", change);
  window.addEventListener("offline", change);
  return () => {
    window.removeEventListener("online", change);
    window.removeEventListener("offline", change);
  };
}
const isOffline = () => !navigator.onLine;
const neverOffline = () => false;

/**
 * `onRetry` reads again; without it the page has another way to recover (a form, a link).
 * R6-12h (words C9 8149089904): while the browser is offline the alert says so, and when the
 * connection comes back a page with `onRetry` reads again by itself, as if Try again were pressed.
 * A read changes nothing, so this is always safe. Without `onRetry` it asks for a reload.
 */
export function LoadFailed({ children, onRetry }: { children: ReactNode; onRetry?: () => void }) {
  const ref = useShown(failedShown);
  const offline = useSyncExternalStore(onConnection, isOffline, neverOffline);
  const retry = (): void => {
    const origin = ref.current;
    const place = origin?.parentElement;
    retried = origin && place ? { place, origin, gen: ++generation } : null;
    onRetry?.();
  };
  const latest = useRef(retry);
  latest.current = retry;
  const wasOffline = useRef(offline);
  useEffect(() => {
    const back = wasOffline.current && !offline;
    wasOffline.current = offline;
    if (back && onRetry !== undefined) latest.current();
  }, [offline, onRetry]);
  return (
    <p role="alert" ref={ref}>
      {children}
      {offline && (
        <>
          {" "}
          {onRetry === undefined
            ? "You are offline. Reload the page when the connection is back."
            : "You are offline. This page reads again when the connection is back."}
        </>
      )}
      {onRetry !== undefined && (
        <>
          {" "}
          <button type="button" onClick={retry}>
            Try again
          </button>
        </>
      )}
    </p>
  );
}

/**
 * Why a read was refused for good: `403 insufficient_role` (the person's role) or
 * `403 forbidden_scope` (the credential's scopes), docs/api-spec-v1.md §6. Reading again cannot
 * change either answer, so the page says so instead of "Could not load … Try again". Any other
 * 403 (`account_locked`) is the session's, and any other failure keeps its retry: null.
 */
export type NoAccessReason = "role" | "scope";
export function noAccess(err: unknown): NoAccessReason | null {
  if (!(err instanceof ApiProblem) || err.problem.status !== 403) return null;
  if (err.problem.code === "insufficient_role") return "role";
  if (err.problem.code === "forbidden_scope") return "scope";
  return null;
}

/** A failed read as a page keeps it: refused for good (by role or scope), or failed (with a retry). */
export const noAccessState = (err: unknown): "failed" | "no-role" | "no-scope" => {
  const why = noAccess(err);
  return why === null ? "failed" : why === "role" ? "no-role" : "no-scope";
};

/**
 * What a page shows for `noAccess`: a fact about the workspace, not a failure, so a quiet status
 * (no red, no alert, no retry), centred like an empty list. `what` is the thing not seen, e.g.
 * "the actions". Counted as a failed read for a retry's focus.
 */
export function NoAccess({ what, reason }: { what: string; reason: NoAccessReason }) {
  const ref = useShown(failedShown);
  return (
    <div className="lr-no-access" role="status">
      <Icon name="policy" size={24} />
      <p ref={ref}>
        {reason === "role"
          ? `Your role in this workspace cannot see ${what}. An owner of this workspace can change your role.`
          : `This sign-in cannot see ${what}.`}
      </p>
    </div>
  );
}
