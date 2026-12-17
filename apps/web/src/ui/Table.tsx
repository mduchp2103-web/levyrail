import { type ReactNode, useId } from "react";
import { Skeleton } from "./Skeleton.js";

export interface Column<Row> {
  key: string;
  header: ReactNode;
  /** "end" for numbers and amounts: right-aligned, tabular figures. */
  align?: "start" | "end";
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
}

/**
 * A data table. It takes the focus and scrolls sideways inside its frame on a narrow screen
 * (keyboard users scroll it with the arrow keys), so the page never widens. Every table is a Tab
 * stop, even one that fits (the app's rule for scrollable regions, a11y-scroll-regions.test.ts).
 * While rows is undefined the placeholders are hidden from assistive technology: the screen says
 * "Loading…" in its own status line.
 */
export function Table<Row>({
  caption,
  captionHidden = false,
  columns,
  rows,
  rowKey,
  loadingRows = 3,
  empty = "Nothing here yet.",
}: TableProps<Row>) {
  const id = useId();
  const loading = rows === undefined;
  return (
    <div className="lr-table-frame">
      <table
        className="lr-table"
        tabIndex={0}
        aria-labelledby={id}
        aria-busy={loading || undefined}
      >
        <caption id={id} className={captionHidden ? "lr-visually-hidden" : "lr-table-caption"}>
          {caption}
        </caption>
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
          {loading &&
            Array.from({ length: loadingRows }, (_, i) => (
              <tr key={`loading-${String(i)}`}>
                {columns.map((c) => (
                  <td key={c.key} data-align={c.align ?? "start"}>
                    <Skeleton width={c.align === "end" ? "1/2" : "3/4"} />
                  </td>
                ))}
              </tr>
            ))}
          {!loading && rows.length === 0 && (
            <tr>
              <td colSpan={columns.length} className="lr-table-empty">
                {empty}
              </td>
            </tr>
          )}
          {!loading &&
            rows.map((row) => (
              <tr key={rowKey(row)}>
                {columns.map((c) => (
                  <td key={c.key} data-align={c.align ?? "start"}>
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
