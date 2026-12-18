import { type ReactNode, useId } from "react";
import { Skeleton } from "./Skeleton.js";

export interface Column<Row> {
  key: string;
  header: ReactNode;
  /** "end" for numbers and amounts: right-aligned, tabular figures. */
  align?: "start" | "end";
  /** The column's name before each value when the table stacks; default: the header, if text. */
  label?: string;
  cell: (row: Row) => ReactNode;
}

export interface TableProps<Row> {
  /** The table's name, shown above it (visually hidden with captionHidden). */
  caption: ReactNode;
  captionHidden?: boolean;
  columns: readonly Column<Row>[];
  rows: readonly Row[] | undefined;
  rowKey: (row: Row) => string;
  /** Rows of placeholders at the final row height while rows is undefined. */
  loadingRows?: number;
  /** What an empty list says (an EmptyState), in one cell across the table. Default: a short line. */
  empty?: ReactNode;
  /**
   * On a phone (640 px or less) each row becomes a block and each value shows its column's name,
   * so nothing sits off-screen. For tables whose key column is not the first one.
   */
  stack?: boolean;
  /**
   * The rows stay while they are read again (a new period, a refresh): the table says
   * aria-busy="true", then "false" once done, and dims its rows meanwhile. Without it,
   * aria-busy is set only while rows is undefined.
   */
  busy?: boolean | undefined;
}

/** The ARIA roles a stacked table states itself: `display: block` drops them in some browsers. */
function roles(stack: boolean) {
  return stack
    ? ({
        table: "table",
        group: "rowgroup",
        row: "row",
        header: "columnheader",
        cell: "cell",
      } as const)
    : ({} as Partial<Record<"table" | "group" | "row" | "header" | "cell", undefined>>);
}

function labelOf<Row>(c: Column<Row>): string | undefined {
  return c.label ?? (typeof c.header === "string" ? c.header : undefined);
}

/**
 * A data table. It takes the focus and scrolls sideways inside its frame on a narrow screen
 * (keyboard users scroll it with the arrow keys), so the page never widens. Every table is a Tab
 * stop, even one that fits (the app's rule for scrollable regions, a11y-scroll-regions.test.ts).
 * While rows is undefined the placeholders are hidden from assistive technology: the screen says
 * "Loading…" in its own status line. With `stack`, a phone shows each row as a block instead.
 */
export function Table<Row>({
  caption,
  captionHidden = false,
  columns,
  rows,
  rowKey,
  loadingRows = 3,
  empty = "Nothing here yet.",
  stack = false,
  busy,
}: TableProps<Row>) {
  const id = useId();
  const loading = rows === undefined;
  const r = roles(stack);
  const label = (c: Column<Row>) => (stack ? labelOf(c) : undefined);
  return (
    <div className="lr-table-frame">
      <table
        className={`lr-table${stack ? " lr-table--stack" : ""}${busy === true ? " lr-table--busy" : ""}`}
        role={r.table}
        tabIndex={0}
        aria-labelledby={id}
        aria-busy={busy === undefined ? loading || undefined : busy || loading}
      >
        <caption id={id} className={captionHidden ? "lr-visually-hidden" : "lr-table-caption"}>
          {caption}
        </caption>
        <thead role={r.group}>
          <tr role={r.row}>
            {columns.map((c) => (
              <th key={c.key} scope="col" role={r.header} data-align={c.align ?? "start"}>
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role={r.group}>
          {loading &&
            Array.from({ length: loadingRows }, (_, i) => (
              <tr key={`loading-${String(i)}`} role={r.row}>
                {columns.map((c) => (
                  <td
                    key={c.key}
                    role={r.cell}
                    data-label={label(c)}
                    data-align={c.align ?? "start"}
                  >
                    <Skeleton width={c.align === "end" ? "1/2" : "3/4"} />
                  </td>
                ))}
              </tr>
            ))}
          {!loading && rows.length === 0 && (
            <tr role={r.row}>
              <td role={r.cell} colSpan={columns.length} className="lr-table-empty">
                {empty}
              </td>
            </tr>
          )}
          {!loading &&
            rows.map((row) => (
              <tr key={rowKey(row)} role={r.row}>
                {columns.map((c) => (
                  <td
                    key={c.key}
                    role={r.cell}
                    data-label={label(c)}
                    data-align={c.align ?? "start"}
                  >
                    {c.cell(row)}
                  </td>
                ))}
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}
