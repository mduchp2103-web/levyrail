import type { MouseEvent } from "react";
import { ACTIVITY_PATH, activityOn } from "./activity-path.js";
import { OVERVIEW_PATH } from "./overview.js";
import { go } from "./router.js";
import { APPROVALS_PATH } from "./routes.js";
import { Icon, type IconName } from "./ui/Icon.js";

/**
 * IA v2 on a phone (brief 7857064738 point 10): a bar at the foot of the screen with Overview,
 * Approvals, Activity (behind its flag) and Menu, which opens the same drawer as ☰. Shown up to
 * 768px (styles.css). An action's page marks Activity, or Approvals while Activity is off.
 */
export function BottomBar({
  path,
  menuOpen,
  onMenu,
}: {
  path: string;
  menuOpen: boolean;
  onMenu: () => void;
}) {
  const actions = activityOn() ? ACTIVITY_PATH : APPROVALS_PATH;
  const items: { href: string; label: string; icon: IconName }[] = [
    { href: OVERVIEW_PATH, label: "Overview", icon: "overview" },
    { href: APPROVALS_PATH, label: "Approvals", icon: "approvals" },
    ...(activityOn()
      ? [{ href: ACTIVITY_PATH, label: "Activity", icon: "activity" as const }]
      : []),
  ];
  const current = (href: string) =>
    path === href || (href === actions && path.startsWith("/actions/"));
  const open = (href: string) => (e: MouseEvent) => {
    // Let the browser handle "open in a new tab" and the like.
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    go(href);
  };
  return (
    <nav className="lr-bottombar" aria-label="Quick links">
      <ul>
        {items.map((i) => (
          <li key={i.href}>
            <a
              href={i.href}
              className="go"
              onClick={open(i.href)}
              {...(current(i.href) ? { "aria-current": "page" as const } : {})}
            >
              <Icon name={i.icon} size={20} />
              <span>{i.label}</span>
            </a>
          </li>
        ))}
        <li>
          <button
            type="button"
            data-menu-toggle=""
            aria-controls="sections"
            aria-expanded={menuOpen}
            onClick={onMenu}
          >
            <Icon name="menu" size={20} />
            <span>Menu</span>
          </button>
        </li>
      </ul>
    </nav>
  );
}
