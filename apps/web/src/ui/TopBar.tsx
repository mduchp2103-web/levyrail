import type { ReactNode } from "react";
import { Badge, type Tone } from "./Badge.js";
import { buttonClass } from "./Button.js";
import { Icon } from "./Icon.js";
import "./shell.css";

export interface TopBarProps {
  /** The page's name, as text (the page keeps its own h1). Last in the breadcrumb, if any. */
  title?: ReactNode;
  /** The pages above this one, as links (Settings › Webhooks). */
  breadcrumb?: readonly { href: string; label: string }[];
  /**
   * The phone's menu button: shown below 960px only, where the Sidebar is in a drawer. Its mark
   * says what a press does: three lines while the drawer is shut, a cross while it is open.
   */
  menu?: { open: boolean; onToggle: () => void; controls: string };
  /** The environment, as a pill ("Live", "Sandbox"). */
  environment?: { label: string; tone: Tone };
  /** The kill switch: always in view. It asks the caller, which opens a confirm Sheet. */
  killSwitch?: { onPress: () => void; on?: boolean };
  /** Other actions, before the kill switch. */
  actions?: ReactNode;
  /** The account menu (Sign out inside), last. */
  account?: ReactNode;
  /** Kept for the switcher until it moves into the Sidebar. */
  switcher?: ReactNode;
}

/**
 * The bar above every signed-in page (spec v1): menu (phone), breadcrumb and title, environment,
 * actions, the kill switch, the account menu. Sticky, 56px.
 */
export function TopBar({
  title,
  breadcrumb,
  menu,
  environment,
  killSwitch,
  actions,
  account,
  switcher,
}: TopBarProps) {
  const kill = killSwitch?.on === true ? "Kill switch is on" : "Kill switch";
  return (
    <div className="lr-topbar">
      {menu !== undefined && (
        <button
          type="button"
          className="lr-topbar-menu"
          aria-label="Menu"
          aria-expanded={menu.open}
          aria-controls={menu.controls}
          data-open={menu.open || undefined}
          onClick={menu.onToggle}
        >
          <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" focusable="false">
            <path
              d={menu.open ? "M5 5l10 10M15 5L5 15" : "M3 5h14M3 10h14M3 15h14"}
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
            />
          </svg>
        </button>
      )}
      {breadcrumb !== undefined && breadcrumb.length > 0 ? (
        <nav className="lr-topbar-trail" aria-label="Breadcrumb">
          <ol>
            {breadcrumb.map((b) => (
              <li key={b.href}>
                <a href={b.href}>{b.label}</a>
              </li>
            ))}
            <li>
              <span aria-current="page">{title}</span>
            </li>
          </ol>
        </nav>
      ) : (
        title !== undefined && <p className="lr-topbar-title">{title}</p>
      )}
      {environment !== undefined && <Badge tone={environment.tone}>{environment.label}</Badge>}
      {switcher !== undefined && <div className="lr-topbar-switcher">{switcher}</div>}
      <div className="lr-topbar-actions">
        {actions}
        {killSwitch !== undefined && (
          <button
            type="button"
            className={`${buttonClass("danger", "sm")} lr-topbar-kill`}
            aria-haspopup="dialog"
            data-on={killSwitch.on === true || undefined}
            onClick={killSwitch.onPress}
          >
            <Icon name="power" />
            <span className="lr-topbar-kill-label">{kill}</span>
          </button>
        )}
        {account}
      </div>
    </div>
  );
}
