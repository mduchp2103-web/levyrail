import type { MouseEvent, ReactNode } from "react";
import "./shell.css";

export interface NavItem {
  href: string;
  label: string;
  /** A 16px glyph, decoration only. */
  icon?: ReactNode;
  current?: boolean;
}
export interface NavSection {
  id: string;
  label: string;
  items: readonly NavItem[];
}

export interface SidebarProps {
  /** The logo and name, a link home. */
  brand: ReactNode;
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
 * The dashboard's column of sections. From 960px it stands on the left of the page; on a phone the
 * same component goes inside a Sheet with side="start". Links are real links (open in a new tab
 * works), the current one has aria-current="page".
 */
export function Sidebar({ brand, sections, pinned, footer, onNavigate, id }: SidebarProps) {
  const link = (item: NavItem) => (
    <a
      href={item.href}
      className="lr-nav-link"
      aria-current={item.current === true ? "page" : undefined}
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
      <span>{item.label}</span>
    </a>
  );
  return (
    <div className="lr-sidebar">
      <div className="lr-sidebar-brand">{brand}</div>
      <nav id={id} className="lr-sidebar-nav" aria-label="Sections">
        {sections.map((s) => (
          <div key={s.id} className="lr-nav-group">
            <p className="lr-nav-group-label" id={`lr-nav-${s.id}`}>
              {s.label}
            </p>
            <ul aria-labelledby={`lr-nav-${s.id}`}>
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
