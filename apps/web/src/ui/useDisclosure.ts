import { type FocusEvent, type KeyboardEvent, type RefObject, useEffect, useState } from "react";

/**
 * The rules of a disclosure panel (WorkspaceSwitcher, AccountMenu), kept in one place:
 * on open the focus goes to `first` inside root; a press outside root or the focus leaving it
 * (Tab) closes the panel; Escape closes it and gives the focus back to the button. No new focus
 * (the window lost it) leaves it open.
 */
export function useDisclosure(
  root: RefObject<HTMLElement | null>,
  button: RefObject<HTMLElement | null>,
  first: () => HTMLElement | null | undefined,
) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    first()?.focus();
    const away = (e: PointerEvent) => {
      if (e.target instanceof Node && root.current?.contains(e.target) !== true) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => {
      document.removeEventListener("pointerdown", away);
    };
    // `first` reads the DOM at open time; a new function each render is no reason to run again.
  }, [open, root]);

  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  return {
    open,
    setOpen,
    close,
    toggle: () => {
      setOpen((o) => !o);
    },
    /** Spread on the root element. */
    rootProps: {
      onBlur: (e: FocusEvent) => {
        const to = e.relatedTarget;
        if (open && to instanceof Node && root.current?.contains(to) !== true) setOpen(false);
      },
      onKeyDown: (e: KeyboardEvent) => {
        if (e.key === "Escape" && open) {
          e.stopPropagation();
          close();
        }
      },
    },
  };
}
