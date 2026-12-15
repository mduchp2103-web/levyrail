import { useId, type ReactNode } from "react";

/**
 * The frame of every page a signed-out person sees (sign-in, the sign-in link, loading, a locked
 * account): the landing's logo and colours, one centred card, and the way back to levyrail.com.
 * The card is the page's one <main> with its one <h1>; the links below are a <footer> landmark.
 */
export function AuthFrame({
  title,
  lead,
  children,
}: {
  title: string;
  /** One line under the heading, on the sign-in page. */
  lead?: string;
  children: ReactNode;
}) {
  return (
    <div className="auth">
      <main className="auth-card">
        <p className="auth-brand">
          <Logo />
          {/* The heading says "Levyrail" itself on the pages that have no other title. */}
          {title !== "Levyrail" && <span>Levyrail</span>}
        </p>
        <h1>{title}</h1>
        {lead !== undefined && <p className="auth-lead">{lead}</p>}
        {children}
      </main>
      <footer className="auth-foot">
        <a href="https://levyrail.com">levyrail.com</a>
        <a href="https://levyrail.com/privacy">Privacy</a>
        <a href="https://levyrail.com/terms">Terms</a>
      </footer>
    </div>
  );
}

/** The landing's mark (infra/landing/public/logo.svg), drawn inline: no request, no CSP change. */
export function Logo({ size = 32 }: { size?: number }) {
  // One id per drawing: two logos on a page must not share the clip path's id.
  const clip = useId();
  return (
    <svg
      className="logo"
      viewBox="0 0 120 120"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <clipPath id={clip}>
          <circle cx="60" cy="60" r="52" />
        </clipPath>
      </defs>
      <circle cx="60" cy="60" r="52" fill="#111" />
      <g clipPath={`url(#${clip})`} stroke="#fff" strokeLinecap="round" fill="none">
        {/* Two paths of length 1 each, so the slow-page mark (busy.tsx) can run them in CSS. */}
        <g className="rails" strokeWidth="5">
          <path pathLength={1} d="M44.3 120.8A108.2 108.2 0 0 1 120.8 44.3" />
          <path pathLength={1} d="M22.2 114.9A131 131 0 0 1 114.9 22.2" />
        </g>
        <path
          d="M51.6 114.8 20.2 103.8M57.8 100.7 28.3 85.1M65.9 87.6 39.2 67.9M76 76 52.4 52.4M87.6 65.9 67.9 39.2M100.7 57.8 85.1 28.3M114.8 51.6 103.8 20.2"
          strokeWidth="4.4"
          opacity=".7"
        />
      </g>
    </svg>
  );
}
