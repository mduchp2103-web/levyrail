import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { initials } from "./WorkspaceSwitcher.js";
import "./account.css";

export interface AccountLink {
  href: string;
  label: string;
}

export interface AccountMenuProps {
  /** The person's name, or their email when there is no name. */
  name: string;
  /** A second line in the panel (the email, the role). */
  detail?: ReactNode;
  /** Links in the panel, above sign out (Settings, API keys). */
  links?: readonly AccountLink[];
  /** Signs out; the caller ends the session and leaves the page. */
  onSignOut: () => void;
}

/**
 * The account at the end of the top bar: a disclosure whose button shows the person's initials
 * and opens a panel with who is signed in, a few links and Sign out. Escape, a press outside or
 * the focus leaving closes it; Escape gives the focus back to the button.
 */
export function AccountMenu({ name, detail, links = [], onSignOut }: AccountMenuProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useId();

  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>(".lr-account-item")?.focus();
    const away = (e: PointerEvent) => {
      if (e.target instanceof Node && root.current?.contains(e.target) !== true) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => {
      document.removeEventListener("pointerdown", away);
    };
  }, [open]);

  return (
    <div
      className="lr-account"
      ref={root}
      onBlur={(e) => {
        const to = e.relatedTarget;
        if (open && to instanceof Node && root.current?.contains(to) !== true) setOpen(false);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.stopPropagation();
          setOpen(false);
          button.current?.focus();
        }
      }}
    >
      <button
        type="button"
        ref={button}
        className="lr-account-button"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => {
          setOpen((o) => !o);
        }}
      >
        <span className="lr-avatar lr-avatar--round" aria-hidden="true">
          {initials(name)}
        </span>
        <span className="lr-visually-hidden">{`Account: ${name}`}</span>
      </button>
      <div id={panel} className="lr-account-panel" role="group" aria-label="Account" hidden={!open}>
        <p className="lr-account-who">
          <span className="lr-account-name">{name}</span>
          {detail !== undefined && <span className="lr-account-detail">{detail}</span>}
        </p>
        {links.length > 0 && (
          <ul>
            {links.map((l) => (
              <li key={l.href}>
                <a className="lr-account-item" href={l.href}>
                  {l.label}
                </a>
              </li>
            ))}
          </ul>
        )}
        <button
          type="button"
          className="lr-account-item lr-account-signout"
          onClick={() => {
            setOpen(false);
            onSignOut();
          }}
        >
          Sign out
        </button>
      </div>
    </div>
  );
}
