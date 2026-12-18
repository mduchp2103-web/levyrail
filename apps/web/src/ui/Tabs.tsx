import { useId, useRef, type KeyboardEvent, type ReactNode } from "react";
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
  const list = useRef<HTMLDivElement>(null);
  const tabId = (id: string) => `${base}-tab-${id}`;
  const panelId = `${base}-panel`;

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
    list.current?.querySelector<HTMLButtonElement>(`[id="${tabId(tab.id)}"]`)?.focus();
  };

  return (
    <div className="lr-tabs">
      <div ref={list} role="tablist" aria-label={label} className="lr-tabs-list">
        {tabs.map((t, i) => {
          const on = t.id === selected;
          return (
            <button
              key={t.id}
              id={tabId(t.id)}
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
        aria-labelledby={tabId(selected)}
        tabIndex={0}
        className="lr-tabs-panel"
      >
        {children}
      </div>
    </div>
  );
}
