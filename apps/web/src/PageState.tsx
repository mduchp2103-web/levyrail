import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { refocus } from "./focus.js";

/**
 * The states every page shows the same way (UX pass, 9/12): a read in progress, a read that did
 * not succeed. A failed read says what is not known and offers to
 * read again: a read changes nothing, so trying it again is always safe — a 503 from the time
 * budget included (unlike a write, whose outcome is then unknown; see WalletEditor).
 */

/*
 * Keyboard focus after "Try again" (WCAG 2.4.3). The button goes away when the page reads again,
 * so the browser drops the focus to <body>. Pressing it remembers the element that held the
 * failed state; once a commit shows that place neither loading nor failed, the focus goes to the
 * page's heading, or to the new alert if the read failed again. It moves only if the focus was
 * lost (`refocus`), and only after React has committed (passive effects), never from the request.
 */
const loadingShown = new Set<HTMLElement>();
const failedShown = new Set<HTMLElement>();
let retried: HTMLElement | null = null;

const within = (shown: Set<HTMLElement>, place: HTMLElement) =>
  [...shown].find((el) => el.isConnected && place.contains(el));

/** The nearest h1 around `place`: the screen's heading. */
function heading(place: HTMLElement): HTMLElement | null {
  for (let el: HTMLElement | null = place; el !== null; el = el.parentElement) {
    const h1 = el.querySelector("h1");
    if (h1 !== null) return h1;
  }
  return null;
}

/** A heading or an alert takes the focus only from script, not from Tab. */
function focusTarget(el: HTMLElement | null | undefined) {
  if (el !== null && el !== undefined && !el.hasAttribute("tabindex")) el.tabIndex = -1;
  return el;
}

function settleRetry(): void {
  const place = retried;
  if (place === null) return;
  if (!place.isConnected) {
    retried = null;
    return;
  }
  if (within(loadingShown, place) !== undefined) return; // still reading
  retried = null;
  const failedAgain = within(failedShown, place);
  refocus(focusTarget(failedAgain ?? heading(place)));
}

/**
 * Registers a shown state during the commit (layout effects), so that every passive effect after
 * it sees the whole new page; when the state comes or goes, a pending retry may have settled.
 */
function useShown(shown: Set<HTMLElement>) {
  const ref = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    shown.add(el);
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
  return (
    <p role="status" ref={ref}>
      {children}
    </p>
  );
}

/** `onRetry` reads again; without it the page has another way to recover (a form, a link). */
export function LoadFailed({ children, onRetry }: { children: ReactNode; onRetry?: () => void }) {
  const ref = useShown(failedShown);
  return (
    <p role="alert" ref={ref}>
      {children}
      {onRetry !== undefined && (
        <>
          {" "}
          <button
            type="button"
            onClick={() => {
              retried = ref.current?.parentElement ?? null;
              onRetry();
            }}
          >
            Try again
          </button>
        </>
      )}
    </p>
  );
}
