import type { ReactNode } from "react";

/**
 * The states every page shows the same way (UX pass, 9/12): a read in progress, a read that did
 * not succeed. A failed read says what is not known and offers to
 * read again: a read changes nothing, so trying it again is always safe — a 503 from the time
 * budget included (unlike a write, whose outcome is then unknown; see WalletEditor).
 */
export function Loading({ children = "Loading…" }: { children?: ReactNode }) {
  return <p role="status">{children}</p>;
}

/** `onRetry` reads again; without it the page has another way to recover (a form, a link). */
export function LoadFailed({ children, onRetry }: { children: ReactNode; onRetry?: () => void }) {
  return (
    <p role="alert">
      {children}
      {onRetry !== undefined && (
        <>
          {" "}
          <button type="button" onClick={onRetry}>
            Try again
          </button>
        </>
      )}
    </p>
  );
}
