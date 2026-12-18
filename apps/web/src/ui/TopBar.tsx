import type { ReactNode } from "react";
import "./shell.css";

export interface TopBarProps {
  /** The page's name, as text (the page keeps its own h1). */
  title?: ReactNode;
  /** The phone's menu button: shown below 960px only, where the Sidebar is in a drawer. */
  menu?: { open: boolean; onToggle: () => void; controls: string };
  /** The workspace switcher, beside the title. */
  switcher?: ReactNode;
  /** Actions at the end (a primary button, a link). */
  actions?: ReactNode;
}

/** The bar above every signed-in page: menu (phone), title, workspace, actions. Sticky. */
export function TopBar({ title, menu, switcher, actions }: TopBarProps) {
  return (
    <div className="lr-topbar">
      {menu !== undefined && (
        <button
          type="button"
          className="lr-topbar-menu"
          aria-label="Menu"
          aria-expanded={menu.open}
          aria-controls={menu.controls}
          onClick={menu.onToggle}
        >
          <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" focusable="false">
            <path
              d="M3 5h14M3 10h14M3 15h14"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
            />
          </svg>
        </button>
      )}
      {title !== undefined && <p className="lr-topbar-title">{title}</p>}
      {switcher !== undefined && <div className="lr-topbar-switcher">{switcher}</div>}
      {actions !== undefined && <div className="lr-topbar-actions">{actions}</div>}
    </div>
  );
}
