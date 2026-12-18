import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Table } from "../src/ui/Table.js";

afterEach(cleanup);

interface Row {
  id: string;
  name: string;
}
const COLUMNS = [{ key: "name", header: "Name", cell: (r: Row) => r.name }];
const ROWS: Row[] = [{ id: "a", name: "First" }];

// rows passed explicitly: a default parameter would replace an explicit undefined.
const table = (busy: boolean | undefined, rows: Row[] | undefined) => (
  <Table caption="Things" columns={COLUMNS} rows={rows} rowKey={(r) => r.id} busy={busy} />
);

describe("Table busy: rows kept while read again", () => {
  it("busy says aria-busy true and keeps the rows; done says false, not absent", () => {
    const { rerender } = render(table(true, ROWS));
    const t = screen.getByRole("table", { name: "Things" });
    expect(t.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByText("First")).toBeTruthy();
    expect(t.classList.contains("lr-table--busy")).toBe(true);
    rerender(table(false, ROWS));
    expect(t.getAttribute("aria-busy")).toBe("false");
    expect(t.classList.contains("lr-table--busy")).toBe(false);
  });

  it("without busy, aria-busy is set only while rows is undefined (as before)", () => {
    const { rerender } = render(table(undefined, undefined));
    const t = screen.getByRole("table", { name: "Things" });
    expect(t.getAttribute("aria-busy")).toBe("true");
    rerender(table(undefined, ROWS));
    expect(t.hasAttribute("aria-busy")).toBe(false);
  });

  it("busy false while rows is still undefined: still busy", () => {
    render(table(false, undefined));
    expect(screen.getByRole("table", { name: "Things" }).getAttribute("aria-busy")).toBe("true");
  });

  it("ui.css: busy rows dim by opacity only, with a token transition", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "ui", "ui.css"), "utf8");
    expect(css).toMatch(/\.lr-table\.lr-table--busy tbody\s*\{\s*opacity:\s*0?\.\d+;\s*\}/);
    expect(css).toMatch(/\.lr-table tbody\s*\{\s*transition:\s*opacity var\(--lr-duration-fast\)/);
  });
});
