/**
 * The shared parts of the web-v3 dashboard (C12's sheet, docs/design/dashboard-v2/parts.html at
 * bff850a1c). A page is made only of these, inside the shell. Sizes are fixed so content lands
 * without a shift; every value is a token (parts.css). Charts are in charts.tsx.
 */
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Link, navigate, useSearch } from "../router.js";
import { Skeleton } from "../ui/Skeleton.js";
import "./parts.css";

/** 1. Page head: the title, one line of context, at most one primary action on the right. */
export function PageHead({
  title,
  context,
  primary,
  actions,
  titleRef,
}: {
  title: ReactNode;
  /** One line: client, range, "times in UTC". No marketing sentence. */
  context?: ReactNode;
  /** The one primary button. */
  primary?: ReactNode;
  /** Quiet buttons or links before it. */
  actions?: ReactNode;
  titleRef?: React.Ref<HTMLHeadingElement>;
}) {
  return (
    <header className="v3-head">
      <div className="v3-head-text">
        <h1 className="v3-head-title" tabIndex={-1} ref={titleRef}>
          {title}
        </h1>
        {context !== undefined && <p className="v3-head-context">{context}</p>}
      </div>
      {(primary !== undefined || actions !== undefined) && (
        <div className="v3-head-actions">
          {actions}
          {primary}
        </div>
      )}
    </header>
  );
}

const NARROW = "(max-width: 640px)";
function subscribeNarrow(change: () => void): () => void {
  if (typeof window.matchMedia !== "function") return () => undefined;
  const m = window.matchMedia(NARROW);
  m.addEventListener("change", change);
  return () => {
    m.removeEventListener("change", change);
  };
}
/** True at a phone's width (640px or less): tables become list rows there. */
export function useNarrow(): boolean {
  return useSyncExternalStore(
    subscribeNarrow,
    () => typeof window.matchMedia === "function" && window.matchMedia(NARROW).matches,
    () => false,
  );
}

/** 3. List row: a title, a meta line, one trailing slot (a button, an amount or ›). */
export function ListRow({
  title,
  meta,
  trailing,
  href,
}: {
  title: ReactNode;
  meta?: ReactNode;
  trailing?: ReactNode;
  /** The whole row is the link; the title is its name. */
  href?: string;
}) {
  const body = (
    <>
      <span className="v3-row-title">{title}</span>
      {meta !== undefined && <span className="v3-row-meta">{meta}</span>}
    </>
  );
  return (
    <li className="v3-row">
      {href === undefined ? (
        <div className="v3-row-main">{body}</div>
      ) : (
        <Link to={href} className="go" data-v3-row>
          {body}
        </Link>
      )}
      {trailing !== undefined ? (
        <span className="v3-row-trail">{trailing}</span>
      ) : (
        href !== undefined && (
          <span className="v3-row-trail v3-row-chevron" aria-hidden="true">
            ›
          </span>
        )
      )}
    </li>
  );
}

export interface V3Column<Row> {
  key: string;
  header: string;
  /** A fixed width ("96px", "20%"); the column without one takes the rest. */
  width?: string;
  align?: "start" | "end";
  cell: (row: Row) => ReactNode;
  /** The long text's whole value, for the title of a cut cell. */
  full?: (row: Row) => string;
}

/**
 * 2. Table: fixed columns, rows 48px high, one line each; the whole row is the link; skeleton rows
 * at the same height while rows is undefined (five on a first visit). At 640px or less it becomes
 * list rows (`listRow`), never a stack of labelled lines. `busy`: kept rows stay, dimmed.
 */
export function DataTable<Row>({
  caption,
  columns,
  rows,
  rowKey,
  rowHref,
  rowName,
  listRow,
  empty,
  busy = false,
  loadingRows = 5,
}: {
  caption: string;
  columns: readonly V3Column<Row>[];
  rows: readonly Row[] | undefined;
  rowKey: (row: Row) => string;
  rowHref?: (row: Row) => string;
  /** The row link's name: the key column's text. Required with rowHref. */
  rowName?: (row: Row) => string;
  listRow: (row: Row) => { title: ReactNode; meta?: ReactNode; trailing?: ReactNode };
  empty: ReactNode;
  busy?: boolean;
  loadingRows?: number;
}) {
  const narrow = useNarrow();
  const loading = rows === undefined;
  if (!loading && rows.length === 0) return <div className="v3-table-empty">{empty}</div>;
  if (narrow)
    return (
      <ul
        className={`v3-list${busy ? " v3-busy" : ""}`}
        aria-label={caption}
        aria-busy={loading || busy}
      >
        {loading
          ? Array.from({ length: loadingRows }, (_, i) => (
              <li key={i} className="v3-row v3-row--loading" aria-hidden="true">
                <span className="v3-row-main">
                  <Skeleton width="3/4" />
                  <Skeleton width="1/2" />
                </span>
              </li>
            ))
          : rows.map((row) => (
              <ListRow
                key={rowKey(row)}
                {...listRow(row)}
                {...(rowHref === undefined ? {} : { href: rowHref(row) })}
              />
            ))}
      </ul>
    );
  return (
    <div className="v3-table-frame">
      <table
        className={`v3-table${busy ? " v3-busy" : ""}`}
        aria-busy={loading || busy}
        aria-label={caption}
        tabIndex={0}
      >
        <caption className="lr-visually-hidden">{caption}</caption>
        <colgroup>
          {columns.map((c) => (
            <col key={c.key} style={c.width === undefined ? undefined : { width: c.width }} />
          ))}
        </colgroup>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} scope="col" data-align={c.align ?? "start"}>
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {loading
            ? Array.from({ length: loadingRows }, (_, i) => (
                <tr key={i} aria-hidden="true" className="v3-tr-loading">
                  {columns.map((c) => (
                    <td key={c.key} data-align={c.align ?? "start"}>
                      <Skeleton width={c.align === "end" ? "1/2" : "3/4"} />
                    </td>
                  ))}
                </tr>
              ))
            : rows.map((row) => (
                <TableRow
                  key={rowKey(row)}
                  row={row}
                  columns={columns}
                  href={rowHref?.(row)}
                  name={rowName?.(row)}
                />
              ))}
        </tbody>
      </table>
    </div>
  );
}

function TableRow<Row>({
  row,
  columns,
  href,
  name,
}: {
  row: Row;
  columns: readonly V3Column<Row>[];
  href: string | undefined;
  name: string | undefined;
}) {
  // The row is one link for the keyboard and screen readers (on its first cell, named by the key
  // text); a press anywhere else on the row follows it too, unless the press was on a control.
  const open = (e: React.MouseEvent<HTMLTableRowElement>) => {
    if (href === undefined || e.defaultPrevented || e.button !== 0) return;
    if ((e.target as HTMLElement).closest("a, button, input, select, textarea, summary")) return;
    if (window.getSelection()?.toString()) return;
    navigate(href);
  };
  return (
    <tr className={href === undefined ? undefined : "v3-tr-link"} onClick={open}>
      {columns.map((c, i) => (
        <td key={c.key} data-align={c.align ?? "start"} title={c.full?.(row)}>
          {i === 0 && href !== undefined ? (
            <Link to={href} className="go" data-row-link aria-label={name}>
              {c.cell(row)}
            </Link>
          ) : (
            c.cell(row)
          )}
        </td>
      ))}
    </tr>
  );
}

/** 4. Card: a 52px head (title, one quiet link on the right), then a body. */
export function Panel({
  title,
  count,
  link,
  children,
  level = 2,
}: {
  title: string;
  /** A count beside the title, only when the API gives it. */
  count?: number;
  link?: { to: string; label: string };
  children: ReactNode;
  level?: 2 | 3;
}) {
  const id = useId();
  const H = level === 2 ? "h2" : "h3";
  return (
    <section className="v3-card" aria-labelledby={id}>
      <div className="v3-card-head">
        <H id={id} className="v3-card-title">
          {title}
          {count !== undefined && <span className="v3-card-count"> ({count})</span>}
        </H>
        {link !== undefined && (
          <Link to={link.to} className="go" data-v3-card-link>
            {link.label}
          </Link>
        )}
      </div>
      <div className="v3-card-body">{children}</div>
    </section>
  );
}

/** 5. Status: one word and a dot, the colour from the tone's soft/border tokens. Never the enum. */
export type V3Tone = "success" | "info" | "neutral" | "warning" | "danger" | "muted";
export function Status({ tone, children }: { tone: V3Tone; children: ReactNode }) {
  return (
    <span className="v3-status" data-tone={tone}>
      <span className="v3-status-dot" aria-hidden="true" />
      {children}
    </span>
  );
}

/** The evidence words of round 3, for a result as the receipt states it. */
export const VERDICT: Record<string, { word: string; tone: V3Tone }> = {
  verified: { word: "Verified", tone: "success" },
  observed: { word: "Observed", tone: "info" },
  self_reported: { word: "Self-reported", tone: "neutral" },
  unknown: { word: "Outcome unknown", tone: "warning" },
  waiting: { word: "Waiting", tone: "warning" },
  rejected: { word: "Rejected", tone: "danger" },
  not_run: { word: "Not run yet", tone: "muted" },
};

/** The current value of one query parameter of the address, and a setter that keeps history. */
export function useQueryParam(name: string): [string | null, (value: string | null) => void] {
  const query = useSearch();
  const value = new URLSearchParams(query).get(name);
  const set = (next: string | null) => {
    const q = new URLSearchParams(window.location.search);
    if (next === null) q.delete(name);
    else q.set(name, next);
    const s = q.toString();
    navigate(`${window.location.pathname}${s === "" ? "" : `?${s}`}`, { replace: true });
  };
  return [value, set];
}

export interface FilterOption {
  value: string;
  label: string;
  /** Shown only when the API gives the count. */
  count?: number;
}
/**
 * 6. Filter: 32px chips, one pressed; it lives in the address (`param`), so Back and a shared link
 * keep it. The page keeps the old rows, dimmed, until the new ones come.
 */
export function FilterChips({
  label,
  param,
  options,
}: {
  label: string;
  param: string;
  /** The first option is the default (no parameter). */
  options: readonly FilterOption[];
}) {
  const [value, set] = useQueryParam(param);
  const current = value ?? options[0]?.value;
  return (
    <div className="v3-filter" role="group" aria-label={label}>
      {options.map((o, i) => (
        <button
          key={o.value}
          type="button"
          className="v3-chip"
          aria-pressed={o.value === current}
          onClick={() => {
            set(i === 0 ? null : o.value);
          }}
        >
          {o.label}
          {o.count !== undefined && (
            <>
              {" "}
              <span className="v3-chip-count">{o.count}</span>
            </>
          )}
        </button>
      ))}
    </div>
  );
}

/** 7a. Empty: what will appear here, and the one step that makes it appear. No picture. */
export function Empty({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="v3-empty">
      <p className="v3-empty-title">{title}</p>
      {children !== undefined && <p className="v3-empty-text">{children}</p>}
      {action}
    </div>
  );
}

/**
 * 7b. Error: in place of the part that failed, never the whole page. Kept data stays under it;
 * the request id can be copied.
 */
export function ErrorNotice({
  what,
  kept,
  requestId,
  onRetry,
}: {
  /** "receipts": "Could not load receipts". */
  what: string;
  /** True when an earlier copy is still shown below. */
  kept: boolean;
  requestId?: string | undefined;
  onRetry?: () => void;
}) {
  return (
    <div className="v3-error" role="alert">
      <p className="v3-error-title">Could not load {what}</p>
      <p className="v3-error-text">
        {kept
          ? "The server did not answer. What you saw before is still shown below."
          : "The server did not answer."}
        {requestId !== undefined && (
          <>
            {" "}
            <code className="v3-error-req">req {requestId}</code>
          </>
        )}
      </p>
      {onRetry !== undefined && (
        <button type="button" className="v3-quiet" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}

/** 9. Form field: the label above, the field 40px high, the hint below, the error in words. */
export function Field({
  label,
  hint,
  error,
  unit,
  children,
}: {
  label: string;
  hint?: ReactNode;
  error?: string | null | undefined;
  /** A currency or unit drawn inside the field's end. */
  unit?: string;
  children: (props: {
    id: string;
    "aria-describedby": string | undefined;
    "aria-invalid": boolean | undefined;
  }) => ReactNode;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const bad = error !== null && error !== undefined && error !== "";
  const described = [hint === undefined ? null : hintId, bad ? errorId : null]
    .filter((x) => x !== null)
    .join(" ");
  return (
    <div className="v3-field" data-invalid={bad || undefined}>
      <label htmlFor={id} className="v3-field-label">
        {label}
      </label>
      <div className="v3-field-box">
        {children({
          id,
          "aria-describedby": described === "" ? undefined : described,
          "aria-invalid": bad || undefined,
        })}
        {unit !== undefined && (
          <span className="v3-field-unit" aria-hidden="true">
            {unit}
          </span>
        )}
      </div>
      {hint !== undefined && (
        <p id={hintId} className="v3-field-hint">
          {hint}
        </p>
      )}
      {bad && (
        <p id={errorId} className="v3-field-error">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * 10a. Dialog: only for what cannot be undone and is not the page's main path. Its title is the
 * question with the object named; its buttons name the act. Opens in one frame; Escape keeps.
 */
export function Dialog({
  title,
  children,
  act,
  keep = "Keep it",
  danger = true,
  busy = false,
  onAct,
  onKeep,
}: {
  title: string;
  children?: ReactNode;
  /** The act's name: "Revoke key", never "OK". */
  act: string;
  keep?: string;
  danger?: boolean;
  busy?: boolean;
  onAct: () => void;
  onKeep: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const back = useRef<Element | null>(null);
  const titleId = useId();
  useEffect(() => {
    back.current = document.activeElement;
    const d = ref.current;
    if (d !== null && typeof d.showModal === "function" && !d.open) d.showModal();
    return () => {
      if (back.current instanceof HTMLElement) back.current.focus();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className="v3-dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onKeep();
      }}
    >
      <h2 id={titleId} className="v3-dialog-title">
        {title}
      </h2>
      {children !== undefined && <div className="v3-dialog-body">{children}</div>}
      <div className="v3-dialog-actions">
        <button type="button" className="v3-quiet" disabled={busy} onClick={onKeep} autoFocus>
          {keep}
        </button>
        <button
          type="button"
          className={danger ? "v3-act v3-act--danger" : "v3-act"}
          disabled={busy}
          onClick={onAct}
        >
          {act}
        </button>
      </div>
    </dialog>
  );
}

/**
 * 10b. In-place confirm: everything else that asks, under the button that asked. The first press
 * shows this and sends nothing; the act sends. Escape or Back undoes it, and the focus returns to
 * the button that opened it.
 */
export function useInPlaceConfirm(): {
  open: boolean;
  ask: (from: HTMLElement | null) => void;
  confirm: (props: {
    question: ReactNode;
    act: string;
    busy?: boolean;
    onAct: () => void;
  }) => ReactNode;
} {
  const [open, setOpen] = useState(false);
  const from = useRef<HTMLElement | null>(null);
  const actRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (open) actRef.current?.focus();
  }, [open]);
  const close = () => {
    setOpen(false);
    from.current?.focus();
  };
  return {
    open,
    ask: (el) => {
      from.current = el;
      setOpen(true);
    },
    confirm: ({ question, act, busy = false, onAct }) =>
      open ? (
        <div
          className="v3-confirm"
          role="group"
          aria-label="Confirm"
          onKeyDown={(e: KeyboardEvent) => {
            if (e.key === "Escape" && !busy) {
              e.stopPropagation();
              close();
            }
          }}
        >
          <p className="v3-confirm-q">{question}</p>
          <button type="button" className="v3-quiet" disabled={busy} onClick={close}>
            Back
          </button>
          <button
            type="button"
            ref={actRef}
            className="v3-act v3-act--danger"
            disabled={busy}
            onClick={onAct}
          >
            {act}
          </button>
        </div>
      ) : null,
  };
}
