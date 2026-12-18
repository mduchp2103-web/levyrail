import { type ReactNode, useId, useRef } from "react";
import { useDisclosure } from "./useDisclosure.js";
import "./switcher.css";

export interface Workspace {
  id: string;
  name: string;
  /** A second line (a site, a plan), optional. */
  detail?: string;
}

export interface WorkspaceSwitcherProps {
  workspaces: readonly Workspace[];
  currentId: string;
  /** Called with the chosen id; the caller switches the session and re-renders. */
  onSelect: (id: string) => void;
  /** Under the list, inside the panel: an "Add a client" form, a link. */
  footer?: ReactNode;
  /** The panel's name for assistive technology. */
  label?: string;
}

/** Up to two letters, upper case: "Acme Bakery" → "AB". */
export function initials(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .filter((w) => w !== "");
  return words
    .slice(0, 2)
    .map((w) => w.charAt(0).toUpperCase())
    .join("");
}

/**
 * The workspace (client) this session acts for, and the way to change it. A disclosure: the
 * button says which workspace is current and opens a panel of the others. Escape or a press
 * outside closes it and the focus goes back to the button. On a phone the panel sits at the
 * bottom of the screen.
 */
export function WorkspaceSwitcher({
  workspaces,
  currentId,
  onSelect,
  footer,
  label = "Workspaces",
}: WorkspaceSwitcherProps) {
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useId();
  const current = workspaces.find((w) => w.id === currentId);
  const { open, close, toggle, rootProps } = useDisclosure(
    root,
    button,
    () =>
      root.current?.querySelector<HTMLElement>("[data-current]") ??
      root.current?.querySelector<HTMLElement>(".lr-switcher-option"),
  );

  return (
    <div className="lr-switcher" ref={root} {...rootProps}>
      <button
        type="button"
        ref={button}
        className="lr-switcher-button"
        aria-expanded={open}
        aria-controls={panel}
        onClick={toggle}
      >
        <span className="lr-avatar" aria-hidden="true">
          {initials(current?.name ?? "?")}
        </span>
        <span className="lr-switcher-name">
          <span className="lr-visually-hidden">Workspace:</span>{" "}
          {current?.name ?? "Choose a workspace"}
        </span>
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
          <path
            d="m4 6 4 4 4-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      </button>
      <div id={panel} className="lr-switcher-panel" role="group" aria-label={label} hidden={!open}>
        <ul>
          {workspaces.map((w) => (
            <li key={w.id}>
              <button
                type="button"
                className="lr-switcher-option"
                aria-current={w.id === currentId ? "true" : undefined}
                data-current={w.id === currentId ? "" : undefined}
                onClick={() => {
                  close();
                  if (w.id !== currentId) onSelect(w.id);
                }}
              >
                <span className="lr-avatar" aria-hidden="true">
                  {initials(w.name)}
                </span>
                <span className="lr-switcher-text">
                  <span>{w.name}</span>
                  {w.detail !== undefined && (
                    <span className="lr-switcher-detail">
                      <span className="lr-visually-hidden">,</span> {w.detail}
                    </span>
                  )}
                </span>
                {w.id === currentId && (
                  <svg
                    viewBox="0 0 16 16"
                    width="16"
                    height="16"
                    aria-hidden="true"
                    focusable="false"
                  >
                    <path
                      d="m3.5 8.5 3 3 6-7"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.75"
                      strokeLinecap="round"
                    />
                  </svg>
                )}
              </button>
            </li>
          ))}
        </ul>
        {footer !== undefined && <div className="lr-switcher-foot">{footer}</div>}
      </div>
    </div>
  );
}
