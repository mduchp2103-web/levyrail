import { type MouseEvent, type ReactNode, useEffect, useRef, useState } from "react";
import "./shell.css";
import { prefetchProps } from "../router.js";

export interface NavItem {
  href: string;
  label: string;
  /** A 16px glyph, decoration only. */
  icon?: ReactNode;
  current?: boolean;
  /** A number beside the label (pending approvals), part of the link's name: "Activity, 3 waiting". */
  count?: { n: number; label: string };
}
export interface NavSection {
  id: string;
  /** The group's name, shown as a section header (not a link). None for an ungrouped list. */
  label?: string;
  items: readonly NavItem[];
}

const shown = (item: NavItem) => item.count !== undefined && item.count.n > 0;
const countText = (item: NavItem) =>
  item.count === undefined ? "" : `${String(item.count.n)} ${item.count.label}`;

export interface SidebarProps {
  /** The logo and name, a link home. */
  brand: ReactNode;
  /** The workspace switcher, at the top of the column under the brand. */
  workspace?: ReactNode;
  sections: readonly NavSection[];
  /** One item kept at the foot of the column, in view on a short screen (the kill switch). */
  pinned?: NavItem;
  /** Under the sections: the account, the workspace switcher, sign out. */
  footer?: ReactNode;
  /** In-app navigation: called for a plain click on a link; the caller calls preventDefault. */
  onNavigate?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void;
  /** The id of the nav, for a menu button's aria-controls. */
  id?: string;
}

/**
 * The dashboard's column of sections. From 1100px it stands on the left of the page, 240px wide;
 * from 960px to 1099px it is a rail of icons whose labels show as tooltips (and stay the links'
 * names); on a phone the same component goes inside a Sheet with side="start". Links are real
 * links (open in a new tab works), the current one has aria-current="page".
 */
export function Sidebar({
  brand,
  workspace,
  sections,
  pinned,
  footer,
  onNavigate,
  id,
}: SidebarProps) {
  // Escape hides the rail's tooltips until the focus or the pointer moves on (WCAG 1.4.13).
  const [hush, setHush] = useState(false);
  // The link under the pointer, and the one it was on at Escape: moving within that link (icon to
  // label) is not moving on, so only another link shows the tooltips again.
  const under = useRef<Element | null>(null);
  const hushedOn = useRef<Element | null>(null);
  useEffect(() => {
    // Anywhere on the page: a tooltip shown by the pointer alone must also yield to Escape.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      hushedOn.current = under.current;
      setHush(true);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
    };
  }, []);
  const link = (item: NavItem) => (
    <a
      href={item.href}
      className="lr-nav-link"
      aria-current={item.current === true ? "page" : undefined}
      {...prefetchProps(item.href)}
      onClick={(e) => {
        // A plain left click only: a modified click (new tab, new window) stays the browser's.
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        onNavigate?.(item.href, e);
      }}
    >
      {item.icon !== undefined && (
        <span className="lr-nav-icon" aria-hidden="true">
          {item.icon}
        </span>
      )}
      <span className="lr-nav-label">
        {item.label}
        {shown(item) && <span className="lr-visually-hidden">{`, ${countText(item)}`}</span>}
      </span>
      {shown(item) && (
        <span className="lr-nav-count" aria-hidden="true">
          {item.count?.n}
        </span>
      )}
    </a>
  );
  return (
    <div className="lr-sidebar">
      <div className="lr-sidebar-brand">{brand}</div>
      {workspace !== undefined && <div className="lr-sidebar-workspace">{workspace}</div>}
      <nav
        id={id}
        className={hush ? "lr-sidebar-nav lr-sidebar-nav--hush" : "lr-sidebar-nav"}
        aria-label="Sections"
        onFocus={() => {
          setHush(false);
        }}
        onPointerOver={(e) => {
          const a = e.target instanceof Element ? e.target.closest("a") : null;
          under.current = a;
          if (a !== hushedOn.current) setHush(false);
        }}
        onPointerLeave={() => {
          under.current = null;
          hushedOn.current = null;
        }}
      >
        {sections.map((s) => (
          <div key={s.id} className="lr-nav-group">
            {s.label !== undefined && (
              <p className="lr-nav-group-label" id={`lr-nav-${s.id}`}>
                {s.label}
              </p>
            )}
            <ul aria-labelledby={s.label === undefined ? undefined : `lr-nav-${s.id}`}>
              {s.items.map((item) => (
                <li key={item.href}>{link(item)}</li>
              ))}
            </ul>
          </div>
        ))}
        {pinned !== undefined && <p className="lr-nav-pinned">{link(pinned)}</p>}
      </nav>
      {footer !== undefined && <div className="lr-sidebar-foot">{footer}</div>}
    </div>
  );
}
