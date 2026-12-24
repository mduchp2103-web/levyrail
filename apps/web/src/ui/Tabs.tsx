import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import "./tabs.css";

export interface Tab {
  id: string;
  label: string;
  /** Shown beside the label and read as part of its name ("Waiting, 3"). Zero is shown. */
  count?: number;
}

/**
 * Tabs over one panel (WAI-ARIA tabs pattern, automatic activation): the selected tab is the only
 * one in the Tab order; arrows move and select, wrapping; Home and End go to the ends. The caller
 * owns `selected` and renders the panel's content as children.
 */
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Tabs({
  label,
  tabs,
  selected,
  onSelect,
  children,
}: {
  label: string;
  tabs: readonly Tab[];
  selected: string;
  onSelect: (id: string) => void;
  children: ReactNode;
}) {
  const base = useId();
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  // The ARIA tabs pattern: the panel is a Tab stop only while nothing in it can take the focus, so
  // a list of links does not get an empty stop before its first row (walk 11, finding 2).
  const panel = useRef<HTMLDivElement>(null);
  const [panelStop, setPanelStop] = useState(true);
  useLayoutEffect(() => {
    const el = panel.current;
    if (el === null) return;
    const check = () => {
      setPanelStop(el.querySelector(FOCUSABLE) === null);
    };
    check();
    const watch = new MutationObserver(check);
    watch.observe(el, { childList: true, subtree: true, attributes: true });
    return () => {
      watch.disconnect();
    };
  }, []);
  // DOM ids from the index, not the caller's id: any string is safe as a tab id.
  const tabId = (index: number) => `${base}-tab-${String(index)}`;
  const panelId = `${base}-panel`;
  // A selected id that is not a tab falls back to the first, so one tab is always in the Tab
  // order and the panel is always labelled.
  const found = tabs.findIndex((t) => t.id === selected);
  const current = found === -1 ? 0 : found;

  // A row wider than its box (five tabs on a phone) shows the selected tab, not a half-cut one at
  // the edge: scrolled to the nearest edge only, so a row that fits never moves (C12 8019460012).
  useEffect(() => {
    const tab = buttons.current[current];
    const list = tab?.parentElement;
    if (tab && list && list.scrollWidth > list.clientWidth)
      tab.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [current]);

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = tabs.length - 1;
    const to =
      e.key === "ArrowRight"
        ? index === last
          ? 0
          : index + 1
        : e.key === "ArrowLeft"
          ? index === 0
            ? last
            : index - 1
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? last
              : undefined;
    const tab = to === undefined ? undefined : tabs[to];
    if (tab === undefined) return;
    e.preventDefault();
    onSelect(tab.id);
    buttons.current[to ?? 0]?.focus();
  };

  return (
    <div className="lr-tabs">
      <div role="tablist" aria-label={label} className="lr-tabs-list">
        {tabs.map((t, i) => {
          const on = i === current;
          return (
            <button
              key={t.id}
              ref={(el) => {
                buttons.current[i] = el;
              }}
              id={tabId(i)}
              type="button"
              role="tab"
              className="lr-tab"
              aria-selected={on}
              aria-controls={on ? panelId : undefined}
              tabIndex={on ? 0 : -1}
              // The name is set whole: the button is a flex row, so its parts would be read with
              // stray spaces ("Waiting , 3"). It starts with the visible label (WCAG 2.5.3).
              aria-label={t.count === undefined ? undefined : `${t.label}, ${String(t.count)}`}
              onClick={() => {
                onSelect(t.id);
              }}
              onKeyDown={(e) => {
                onKeyDown(e, i);
              }}
            >
              {t.label}
              {t.count !== undefined && (
                <span className="lr-tab-count" aria-hidden="true">
                  {t.count}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div
        id={panelId}
        role="tabpanel"
        ref={panel}
        aria-labelledby={tabId(current)}
        tabIndex={panelStop ? 0 : undefined}
        className="lr-tabs-panel"
      >
        {children}
      </div>
    </div>
  );
}
