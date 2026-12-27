import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { buttonClass } from "./ui/Button.js";
import { Icon } from "./ui/Icon.js";
import type { NavSection } from "./ui/Sidebar.js";

export interface PalettePage {
  href: string;
  label: string;
  /** The sidebar group it sits in ("Spend"), shown after the name and searched too. */
  group?: string;
  icon?: ReactNode;
}

/** The sidebar's pages, in its order, as the palette's list. */
export function palettePages(sections: readonly NavSection[]): PalettePage[] {
  return sections.flatMap((s) =>
    s.items.map((i) => ({
      href: i.href,
      label: i.label,
      ...(s.label !== undefined ? { group: s.label } : {}),
      ...(i.icon !== undefined ? { icon: i.icon } : {}),
    })),
  );
}

const matches = (page: PalettePage, query: string) => {
  const q = query.trim().toLowerCase();
  if (q === "") return true;
  return `${page.label} ${page.group ?? ""}`.toLowerCase().includes(q);
};

/**
 * Ctrl+K (⌘K on a Mac) and the top bar's search button: go to any page of the sidebar by typing
 * part of its name (IA v2, brief 7857064738 point 9). A combobox over a listbox; arrows move,
 * Enter opens, Escape closes and focus goes back where it was.
 */
export function useCommandPalette(
  pages: readonly PalettePage[],
  go: (href: string) => void,
  /** Who is signed in; null while nobody is: then no key, no button, and an open palette shuts. */
  who: string | null,
) {
  const [open_, setOpen] = useState<string | null>(null);
  // Open for this person only: a sign-out or a switch of client closes it.
  const open = open_ !== null && open_ === who;
  useEffect(() => {
    if (who === null) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing) return; // an IME composition owns the keys
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        // Never over another open modal (a kill switch confirmation): the palette's own is fine.
        const other = [...document.querySelectorAll("dialog[open]")].some(
          (d) => !d.classList.contains("lr-palette"),
        );
        if (other) return;
        e.preventDefault();
        setOpen((o) => (o === who ? null : who));
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
    };
  }, [who]);
  const button =
    who === null ? null : (
      <button
        type="button"
        className={`${buttonClass("ghost", "md")} lr-topbar-search`}
        aria-label="Search pages"
        title="Search pages (Ctrl+K)"
        aria-keyshortcuts="Control+K Meta+K"
        aria-haspopup="dialog"
        onClick={() => {
          setOpen(who);
        }}
      >
        <span className="lr-btn-icon" aria-hidden="true">
          <Icon name="search" />
        </span>
        {/* Search as a field from 960px (shell.html): its name, then the keys. */}
        <span className="lr-topbar-search-label" aria-hidden="true">
          Search pages
        </span>
        <kbd className="lr-topbar-search-keys" aria-hidden="true">
          Ctrl K
        </kbd>
      </button>
    );
  const dialog = open ? (
    <Palette
      pages={pages}
      onClose={() => {
        setOpen(null);
      }}
      onGo={(href) => {
        setOpen(null);
        go(href);
      }}
    />
  ) : null;
  return { button, dialog, open };
}

function Palette({
  pages,
  onClose,
  onGo,
}: {
  pages: readonly PalettePage[];
  onClose: () => void;
  onGo: (href: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const id = useId();
  const shown = useMemo(() => pages.filter((p) => matches(p, query)), [pages, query]);
  const at = Math.min(active, Math.max(shown.length - 1, 0));
  useEffect(() => {
    const d = ref.current;
    if (d === null) return;
    // Focus goes back to what had it, as a native modal dialog does on close.
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!d.open) d.showModal();
    field.current?.focus();
    return () => {
      if (d.open) d.close();
      // Opened by the keys with nothing focused, `before` is <body>, which takes no focus: the
      // page's main then has it (tabIndex -1), where the reader was, and Tab goes on into the
      // page. So does a `before` that has left the page meanwhile.
      const back =
        before !== null && before !== document.body && before.isConnected
          ? before
          : document.querySelector<HTMLElement>("main");
      back?.focus();
    };
  }, []);
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (shown.length === 0) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActive((at + step + shown.length) % shown.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const page = shown[at];
      if (page !== undefined) onGo(page.href);
    }
  };
  const optionId = (i: number) => `${id}-o${String(i)}`;
  return (
    <dialog
      ref={ref}
      className="lr-palette"
      aria-label="Search pages"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        // A click on the backdrop (the dialog itself, outside its box) closes it.
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="lr-palette-box">
        <label className="lr-palette-field">
          <span className="lr-palette-icon" aria-hidden="true">
            <Icon name="search" />
          </span>
          <span className="lr-visually-hidden">Page name</span>
          <input
            ref={field}
            className="lr-palette-input"
            role="combobox"
            aria-expanded="true"
            aria-controls={`${id}-list`}
            aria-autocomplete="list"
            aria-activedescendant={shown.length > 0 ? optionId(at) : undefined}
            placeholder="Go to a page…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onKey}
          />
        </label>
        <ul id={`${id}-list`} role="listbox" aria-label="Pages" className="lr-palette-list">
          {shown.map((p, i) => (
            <li
              key={p.href}
              id={optionId(i)}
              role="option"
              aria-selected={i === at}
              onMouseMove={() => {
                if (i !== at) setActive(i);
              }}
              onClick={() => {
                onGo(p.href);
              }}
            >
              {p.icon !== undefined && (
                <span className="lr-palette-icon" aria-hidden="true">
                  {p.icon}
                </span>
              )}
              <span>{p.label}</span>
              {p.group !== undefined && <span className="lr-palette-group">{p.group}</span>}
            </li>
          ))}
        </ul>
        <p role="status" className={shown.length === 0 ? "lr-palette-empty" : "lr-visually-hidden"}>
          {shown.length === 0
            ? `No page matches “${query.trim()}”.`
            : `${String(shown.length)} ${shown.length === 1 ? "page" : "pages"}`}
        </p>
      </div>
    </dialog>
  );
}
