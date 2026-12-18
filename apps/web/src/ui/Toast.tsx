import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Tone } from "./Badge.js";
import "./toast.css";

export interface ToastInput {
  tone?: Tone;
  title: string;
  description?: string;
}
interface Toast extends ToastInput {
  id: number;
}

/** How long a toast stays when nobody holds it (pointer over it or focus in it). */
export const TOAST_MS = 6000;

const ToastContext = createContext<((t: ToastInput) => void) | null>(null);

/**
 * Show a short confirmation ("Key revoked"). A toast never carries the only copy of something a
 * person must act on: an error that needs a decision stays on the page. A danger toast stays until
 * it is closed (WCAG 2.2.1); the others go after TOAST_MS, paused while pointed at or focused.
 * When the pointer or the focus leaves, the toast gets the full TOAST_MS again (longer, never
 * shorter: intended).
 */
export function useToast(): (t: ToastInput) => void {
  const show = useContext(ToastContext);
  if (show === null) throw new Error("useToast needs a <ToastProvider> above it");
  return show;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const next = useRef(1);
  const show = useCallback((t: ToastInput) => {
    const id = next.current++;
    setToasts((list) => [...list.slice(-2), { ...t, id }]); // at most three on screen
  }, []);
  const close = useCallback((id: number) => {
    setToasts((list) => list.filter((t) => t.id !== id));
  }, []);
  const value = useMemo(() => show, [show]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      {/* The polite region is always in the page, so a screen reader hears the first toast
          too. A danger toast is a role="alert" of its own, outside it, so it is heard once. */}
      <section className="lr-toasts" aria-label="Notifications">
        <div className="lr-toasts-live" aria-live="polite" aria-relevant="additions">
          {toasts
            .filter((t) => t.tone !== "danger")
            .map((t) => (
              <ToastItem
                key={t.id}
                toast={t}
                onClose={() => {
                  close(t.id);
                }}
              />
            ))}
        </div>
        {toasts
          .filter((t) => t.tone === "danger")
          .map((t) => (
            <ToastItem
              key={t.id}
              toast={t}
              onClose={() => {
                close(t.id);
              }}
            />
          ))}
      </section>
    </ToastContext.Provider>
  );
}

function ToastItem({ toast, onClose }: { toast: Toast; onClose: () => void }) {
  const tone = toast.tone ?? "neutral";
  const [held, setHeld] = useState(false);
  // The latest onClose, without restarting the timer each time the list renders again.
  const expire = useEffectEvent(onClose);
  useEffect(() => {
    if (tone === "danger" || held) return;
    const timer = setTimeout(() => {
      expire();
    }, TOAST_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [tone, held]);
  return (
    <div
      className={`lr-toast lr-toast--${tone}`}
      role={tone === "danger" ? "alert" : undefined}
      onPointerEnter={() => {
        setHeld(true);
      }}
      onPointerLeave={() => {
        setHeld(false);
      }}
      onFocus={() => {
        setHeld(true);
      }}
      onBlur={() => {
        setHeld(false);
      }}
    >
      <span className="lr-toast-mark" aria-hidden="true" />
      <div className="lr-toast-text">
        <p className="lr-toast-title">{toast.title}</p>
        {toast.description !== undefined && <p className="lr-toast-desc">{toast.description}</p>}
      </div>
      <button
        type="button"
        className="lr-toast-close"
        aria-label={`Close: ${toast.title}`}
        onClick={onClose}
      >
        <span aria-hidden="true">×</span>
      </button>
    </div>
  );
}
