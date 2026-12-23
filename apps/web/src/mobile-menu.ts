import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

/** The width at and below which the sections hide behind the ☰ button (styles.css and C12's shell.css). */
export const PHONE = "(max-width: 959px)";

/**
 * Whether the window is phone-width (`PHONE`): the account then sits at the drawer's foot, and
 * from 960px in the TopBar. Without `matchMedia` (a test's DOM) it counts as a phone, as before.
 */
export function usePhone(): boolean {
  return useSyncExternalStore(
    (changed) => {
      if (typeof window.matchMedia !== "function") return () => undefined;
      const query = window.matchMedia(PHONE);
      query.addEventListener("change", changed);
      return () => {
        query.removeEventListener("change", changed);
      };
    },
    () => typeof window.matchMedia !== "function" || window.matchMedia(PHONE).matches,
  );
}

/**
 * The ☰ menu of a narrow screen (Đức 7619947422 item 2). Open, it keeps the keyboard between the
 * button and the sections (Tab and Shift+Tab wrap), and Esc, a press outside, a chosen section or
 * a wider window close it. Esc gives the focus back to the button. It is open only on the page it
 * was opened on, so any change of page (Back, a redirect) closes it too.
 */
export function useMobileMenu(path: string) {
  const [openOn, setOpenOn] = useState<string | null>(null);
  // A change of page forgets where it was opened, so coming back there (Back) does not open it
  // again (C7 on #1302). Set during render: React redraws at once, before anything is painted.
  if (openOn !== null && openOn !== path) setOpenOn(null);
  const open = openOn === path;
  const setOpen = useCallback(
    (next: boolean | ((was: boolean) => boolean)) => {
      setOpenOn((on) => {
        const was = on === path;
        return (typeof next === "function" ? next(was) : next) ? path : null;
      });
    },
    [path],
  );
  const button = useRef<HTMLButtonElement>(null);
  const nav = useRef<HTMLElement>(null);
  /** Sign out: on a phone it sits at the foot of the open drawer, after the sections. */
  const after = useRef<HTMLButtonElement>(null);
  const close = useCallback(
    (refocus: boolean) => {
      setOpen(false);
      if (refocus) button.current?.focus();
    },
    [setOpen],
  );

  useEffect(() => {
    if (!open) return;
    nav.current?.querySelector<HTMLElement>("nav a")?.focus();
    // The keyboard goes ☰ → the sections → the foot's controls (Clients, …) → Sign out → ☰, in
    // the drawer's order; the rest of the header is under the backdrop while the drawer is open.
    const ring = () => [
      ...new Set(
        [
          button.current,
          ...(nav.current?.querySelectorAll<HTMLElement>(
            "nav a, .lr-sidebar-foot :is(a, button, select):not([disabled])",
          ) ?? []),
          after.current,
        ].filter((el): el is HTMLElement => el !== null),
      ),
    ];
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close(true);
        return;
      }
      if (e.key !== "Tab") return;
      const stops = ring();
      const at = stops.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      // From outside the ring (a tap on a group's name leaves the focus on the page's body), Tab
      // comes back in at the start and Shift+Tab at the end.
      if (at === -1) stops.at(e.shiftKey ? -1 : 0)?.focus();
      else stops[(at + (e.shiftKey ? stops.length - 1 : 1)) % stops.length]?.focus();
    };
    const onPress = (e: PointerEvent) => {
      const at = e.target instanceof Node ? e.target : null;
      if (nav.current?.contains(at) || button.current?.contains(at) || after.current?.contains(at))
        return;
      // The phone's bottom bar has its own Menu button: its press is the toggle, not "outside".
      if (at instanceof Element && at.closest("[data-menu-toggle]") !== null) return;
      // The backdrop closes the drawer on its own click, so the tap does not reach the page.
      if (at instanceof Element && at.closest(".menu-scrim") !== null) return;
      // Who is signed in sits at the drawer's foot on a phone: a press on it is inside.
      if (at instanceof Element && at.closest(".account > span") !== null) return;
      setOpen(false);
    };
    const wide = typeof window.matchMedia === "function" ? window.matchMedia(PHONE) : null;
    const onWidth = () => {
      if (wide !== null && !wide.matches) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPress);
    wide?.addEventListener("change", onWidth);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPress);
      wide?.removeEventListener("change", onWidth);
    };
  }, [open, close, setOpen]);

  return {
    open,
    button,
    nav,
    after,
    /** Closes the drawer; the focus goes back to ☰ (the backdrop's click, a failed sign-out). */
    dismiss: () => {
      close(true);
    },
    toggle: () => {
      setOpen((was) => !was);
    },
    /** A click on a section inside the menu closes it; the router moves the focus to the page. */
    chosen: (e: { target: EventTarget }) => {
      if (e.target instanceof Element && e.target.closest("a") !== null) setOpen(false);
    },
  };
}
