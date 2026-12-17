import {
  type ReactNode,
  type MouseEvent,
  type SyntheticEvent,
  useEffect,
  useId,
  useRef,
} from "react";
import "./sheet.css";

export interface SheetProps {
  open: boolean;
  /** Called on Escape, on the close button and on a press outside the panel. */
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  /** "end": from the right (from the bottom on a phone). "start": a drawer from the left. */
  side?: "end" | "start";
  /** Actions at the foot (Save, Cancel), kept in view while the body scrolls. */
  footer?: ReactNode;
  children?: ReactNode;
}

/**
 * A panel over the page: from the right from 641px up, from the bottom on a phone; or, with
 * side="start", a drawer from the left (the sections of the dashboard on a phone). A native modal
 * <dialog>, so the browser keeps the focus inside, makes the page behind it inert, closes it on
 * Escape and gives the focus back to the control that opened it. The caller owns `open`.
 */
export function Sheet({
  open,
  onClose,
  title,
  description,
  side = "end",
  footer,
  children,
}: SheetProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descId = useId();
  useEffect(() => {
    const d = ref.current;
    if (d === null) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  const cancel = (e: SyntheticEvent<HTMLDialogElement>) => {
    e.preventDefault(); // Escape: the caller decides, so `open` stays the one source of truth
    onClose();
  };
  const outside = (e: MouseEvent<HTMLDialogElement>) => {
    if (e.target === e.currentTarget) onClose(); // the backdrop, not the panel
  };
  return (
    <dialog
      ref={ref}
      className={`lr-sheet${side === "start" ? " lr-sheet--start" : ""}`}
      aria-labelledby={titleId}
      aria-describedby={description === undefined ? undefined : descId}
      onCancel={cancel}
      onClick={outside}
    >
      <div className="lr-sheet-panel">
        <div className="lr-sheet-head">
          <div>
            <h2 id={titleId} className="lr-sheet-title">
              {title}
            </h2>
            {description !== undefined && (
              <p id={descId} className="lr-sheet-desc">
                {description}
              </p>
            )}
          </div>
          <button type="button" className="lr-sheet-close" aria-label="Close" onClick={onClose}>
            <span aria-hidden="true">×</span>
          </button>
        </div>
        <div className="lr-sheet-body">{children}</div>
        {footer !== undefined && <div className="lr-sheet-foot">{footer}</div>}
      </div>
    </dialog>
  );
}
