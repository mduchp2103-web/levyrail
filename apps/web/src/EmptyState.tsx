import { type ReactNode, useId } from "react";

/**
 * An empty list or empty state (dashboard design pass, item 2): a small drawing in the landing's
 * style, then the caller's own lines. The first line is the title (a paragraph, not a heading: a
 * page keeps one h1 and its own h2s), a second is the guidance, and an action link or button goes
 * where the caller puts it. The caller writes the elements, so their text, role, ref and focus
 * stay exactly as they were. The drawing is decoration only: hidden from assistive technology and
 * never focusable.
 */
export function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div className="empty-state">
      <EmptyArt />
      <div className="empty-state-text">{children}</div>
    </div>
  );
}

/** The landing's mark drawn as an outline: the rails without a load on them. */
function EmptyArt() {
  // One id per drawing: two empty states on a page must not share the clip path's id.
  const clip = useId();
  return (
    <svg
      className="empty-art"
      viewBox="0 0 120 120"
      width="40"
      height="40"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <clipPath id={clip}>
          <circle cx="60" cy="60" r="50" />
        </clipPath>
      </defs>
      <circle className="empty-art-disc" cx="60" cy="60" r="52" strokeWidth="4" />
      <g clipPath={`url(#${clip})`} strokeLinecap="round" fill="none">
        <path
          className="empty-art-rail"
          d="M44.3 120.8A108.2 108.2 0 0 1 120.8 44.3M22.2 114.9A131 131 0 0 1 114.9 22.2"
          strokeWidth="5"
        />
        <path
          className="empty-art-tie"
          d="M51.6 114.8 20.2 103.8M57.8 100.7 28.3 85.1M65.9 87.6 39.2 67.9M76 76 52.4 52.4M87.6 65.9 67.9 39.2M100.7 57.8 85.1 28.3M114.8 51.6 103.8 20.2"
          strokeWidth="4.4"
          strokeDasharray="6 6"
        />
      </g>
    </svg>
  );
}
