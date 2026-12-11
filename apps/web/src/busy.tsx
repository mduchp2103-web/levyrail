import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";

/*
 * The logo shown while a page is slow to load (#278 7627994504). Every <Loading> on screen counts
 * as one read in progress. The mark appears only when reads have been going on for `delayMs`
 * (a fast page gets no wait added), and once shown it stays at least `minMs` so it does not flash.
 * It is a picture only (aria-hidden): each <Loading> already says "Loading…" in a status region.
 */
let reading = 0;
const listeners = new Set<() => void>();
const tell = () => {
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Counts the calling component as a read in progress while it is mounted. */
export function useReading(): void {
  useEffect(() => {
    reading += 1;
    tell();
    return () => {
      reading -= 1;
      tell();
    };
  }, []);
}

export function BusyMark({ delayMs = 300, minMs = 1000 }: { delayMs?: number; minMs?: number }) {
  const busy = useSyncExternalStore(
    subscribe,
    () => reading > 0,
    () => false,
  );
  const [shown, setShown] = useState(false);
  const shownAt = useRef(0);

  useEffect(() => {
    if (busy && !shown) {
      const timer = setTimeout(() => {
        shownAt.current = Date.now();
        setShown(true);
      }, delayMs);
      return () => {
        clearTimeout(timer);
      };
    }
    if (!busy && shown) {
      const left = Math.max(0, minMs - (Date.now() - shownAt.current));
      const timer = setTimeout(() => {
        setShown(false);
      }, left);
      return () => {
        clearTimeout(timer);
      };
    }
    return undefined;
  }, [busy, shown, delayMs, minMs]);

  const clip = useId();
  if (!shown) return null;
  return (
    <div className="busy-mark" aria-hidden="true" data-testid="busy-mark">
      <svg viewBox="0 0 120 120" width="32" height="32" focusable="false">
        <defs>
          <clipPath id={clip}>
            <circle cx="60" cy="60" r="52" />
          </clipPath>
        </defs>
        <circle cx="60" cy="60" r="52" fill="#111" />
        <g clipPath={`url(#${clip})`} stroke="#fff" strokeLinecap="round" fill="none">
          <g className="rails" strokeWidth="5">
            <path pathLength={1} d="M44.3 120.8A108.2 108.2 0 0 1 120.8 44.3" />
            <path pathLength={1} d="M22.2 114.9A131 131 0 0 1 114.9 22.2" />
          </g>
        </g>
      </svg>
    </div>
  );
}
