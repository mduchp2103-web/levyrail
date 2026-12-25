import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StatusBadge, statusLabel, statusTone } from "../src/ui/Badge.js";
import { Button, buttonClass } from "../src/ui/Button.js";
import { Card } from "../src/ui/Card.js";
import { Skeleton } from "../src/ui/Skeleton.js";
import { Table } from "../src/ui/Table.js";

afterEach(cleanup);

const css = readFileSync(join(import.meta.dirname, "..", "src", "ui", "ui.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

describe("Button", () => {
  it("is type=button unless asked, so it never submits a form by accident", () => {
    render(<Button>Details</Button>);
    expect(screen.getByRole("button", { name: "Details" }).getAttribute("type")).toBe("button");
  });

  it("while loading: keeps its name and the focus, is busy, and a press does nothing", () => {
    let pressed = 0;
    const view = render(
      <Button variant="primary" onClick={() => pressed++}>
        Approve
      </Button>,
    );
    const b = screen.getByRole("button", { name: "Approve" });
    b.focus();
    view.rerender(
      <Button variant="primary" loading onClick={() => pressed++}>
        Approve
      </Button>,
    );
    expect(b.getAttribute("aria-busy")).toBe("true");
    expect(b.getAttribute("aria-disabled")).toBe("true");
    expect((b as HTMLButtonElement).disabled).toBe(false); // disabled would drop the focus to <body>
    expect(document.activeElement).toBe(b);
    fireEvent.click(b);
    expect(pressed).toBe(0);
  });

  it("a busy submit button does not submit its form", () => {
    let submitted = 0;
    render(
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submitted++;
        }}
      >
        <Button type="submit" loading>
          Save
        </Button>
      </form>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(submitted).toBe(0);
  });

  it("gives a link the same classes", () => {
    expect(buttonClass("primary", "sm")).toBe("lr-btn lr-btn--primary lr-btn--sm");
  });
});

describe("StatusBadge", () => {
  it("only VERIFIED and AUTHORIZED are green; SUCCEEDED from the executor is not (hard rule 6)", () => {
    expect(statusTone("VERIFIED")).toBe("success");
    expect(statusTone("AUTHORIZED")).toBe("success");
    expect(statusTone("SUCCEEDED")).not.toBe("success");
    expect(statusTone("UNKNOWN")).toBe("warning");
    expect(statusTone("FAILED")).toBe("danger");
  });

  it("a state it does not know is neutral, including names on Object.prototype", () => {
    for (const s of ["SOMETHING_NEW", "constructor", "__proto__", "toString"])
      expect(statusTone(s), s).toBe("neutral");
  });

  it("always shows the word, readable or as given", () => {
    expect(statusLabel("NOT_CHECKED")).toBe("Not checked");
    render(<StatusBadge status="UNKNOWN" />);
    expect(screen.getByText("Outcome unknown").closest(".lr-badge--warning")).not.toBeNull();
    cleanup();
    render(<StatusBadge status="PENDING" label="Waiting for approval" />);
    expect(screen.getByText("Waiting for approval")).not.toBeNull();
  });
});

describe("Card", () => {
  it("is a region named by its heading, at the level asked", () => {
    render(
      <Card title="Recent actions" headingLevel={3}>
        x
      </Card>,
    );
    const region = screen.getByRole("region", { name: "Recent actions" });
    expect(
      within(region).getByRole("heading", { level: 3, name: "Recent actions" }),
    ).not.toBeNull();
  });
});

interface Row {
  id: string;
  name: string;
  cost: string;
}
const columns = [
  { key: "name", header: "Action", cell: (r: Row) => r.name },
  { key: "cost", header: "Cost", align: "end" as const, cell: (r: Row) => r.cost },
];

describe("Table", () => {
  it("is named by its caption and takes the focus, so it can be scrolled from the keyboard", () => {
    render(
      <Table
        caption="Costs"
        columns={columns}
        rows={[{ id: "1", name: "a", cost: "1.00 USD" }]}
        rowKey={(r) => r.id}
      />,
    );
    const table = screen.getByRole("table", { name: "Costs" });
    expect(table.getAttribute("tabindex")).toBe("0");
    expect(within(table).getByRole("cell", { name: "1.00 USD" }).getAttribute("data-align")).toBe(
      "end",
    );
  });

  it("while loading: busy, placeholder rows of the same columns, no data", () => {
    render(
      <Table
        caption="Costs"
        columns={columns}
        rows={undefined}
        rowKey={(r) => r.id}
        loadingRows={4}
      />,
    );
    const table = screen.getByRole("table", { name: "Costs" });
    expect(table.getAttribute("aria-busy")).toBe("true");
    const body = table.querySelectorAll("tbody tr");
    expect(body).toHaveLength(4);
    expect(body[0]?.querySelectorAll("td .lr-skeleton[aria-hidden='true']")).toHaveLength(2);
  });

  it("empty with no message of the caller's: a short default, never a blank body", () => {
    render(<Table caption="Costs" columns={columns} rows={[]} rowKey={(r) => r.id} />);
    expect(screen.getByRole("cell", { name: "Nothing here yet." }).getAttribute("colspan")).toBe(
      "2",
    );
  });

  it("empty: one cell across every column says so", () => {
    render(
      <Table
        caption="Costs"
        columns={columns}
        rows={[]}
        rowKey={(r) => r.id}
        empty="No actions yet."
      />,
    );
    const cell = screen.getByRole("cell", { name: "No actions yet." });
    expect(cell.getAttribute("colspan")).toBe("2");
  });
});

describe("Table, stacked on a phone", () => {
  const stacked = [
    { key: "name", header: "Action", cell: (r: Row) => r.name },
    {
      key: "cost",
      header: <span>Cost</span>,
      label: "Cost",
      align: "end" as const,
      cell: (r: Row) => r.cost,
    },
  ];

  it("keeps the table's roles when its rows become blocks, so a reader still hears the columns", () => {
    render(
      <Table
        caption="Costs"
        columns={stacked}
        rows={[{ id: "1", name: "a", cost: "1.00 USD" }]}
        rowKey={(r) => r.id}
        stack
      />,
    );
    const table = screen.getByRole("table", { name: "Costs" });
    expect(table.classList.contains("lr-table--stack")).toBe(true);
    expect(table.getAttribute("role")).toBe("table");
    expect(table.getAttribute("tabindex")).toBe("0");
    expect(table.querySelectorAll("[role='rowgroup']")).toHaveLength(2);
    expect(table.querySelectorAll("tr[role='row']")).toHaveLength(2);
    // As attributes: jsdom gives th and td their implicit roles, which display: block can drop.
    expect(table.querySelectorAll("th[role='columnheader']")).toHaveLength(2);
    expect(table.querySelectorAll("tbody td[role='cell']")).toHaveLength(2);
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((h) => h.textContent),
    ).toEqual(["Action", "Cost"]);
    expect(within(table).getByRole("cell", { name: "1.00 USD" })).toBeTruthy();
  });

  it("each cell carries its column's name: the header text, or the column's label", () => {
    render(
      <Table
        caption="Costs"
        columns={stacked}
        rows={[{ id: "1", name: "a", cost: "1.00 USD" }]}
        rowKey={(r) => r.id}
        stack
      />,
    );
    const cells = screen.getByRole("table").querySelectorAll("tbody td");
    expect([...cells].map((c) => c.getAttribute("data-label"))).toEqual(["Action", "Cost"]);
  });

  it("without stack nothing changes: no class, no data-label", () => {
    render(
      <Table
        caption="Costs"
        columns={columns}
        rows={[{ id: "1", name: "a", cost: "1.00 USD" }]}
        rowKey={(r) => r.id}
      />,
    );
    const table = screen.getByRole("table");
    expect(table.classList.contains("lr-table--stack")).toBe(false);
    expect(table.querySelector("[data-label]")).toBeNull();
  });

  it("ui.css stacks it at 640 px or less, hides the header row only visually, and names each value", () => {
    const at = css.indexOf("@media (max-width: 640px)");
    expect(at).toBeGreaterThan(-1);
    const phone = css.slice(at);
    expect(phone).toMatch(/\.lr-table--stack[^{]*thead\s*\{[^}]*clip-path:\s*inset\(50%\)/);
    expect(phone).toMatch(/\.lr-table--stack[^{]*tr\s*[,{][^}]*display:\s*block/);
    expect(phone).toMatch(
      /\.lr-table--stack[^{]*td::before\s*\{[^}]*content:\s*attr\(data-label\)\s*\/\s*""/,
    );
    expect(phone).toMatch(/\.lr-table--stack[^{]*tbody td\s*\{[^}]*height:\s*auto/);
  });
});

describe("Skeleton", () => {
  it("is hidden from assistive technology", () => {
    const { container } = render(<Skeleton shape="title" width="1/2" />);
    expect(container.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("ui.css", () => {
  it("reads tokens only: no raw colour", () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  });

  it("animates and transitions transform and opacity only", () => {
    for (const m of css.matchAll(/transition:\s*([^;]+);/g))
      for (const part of (m[1] ?? "").split(","))
        expect(part.trim().split(/\s+/)[0], part).toMatch(/^(transform|opacity)$/);
    for (const m of css.matchAll(/@keyframes[^{]+\{([\s\S]*?)\n\}/g))
      for (const p of (m[1] ?? "").matchAll(/([a-z-]+)\s*:/g))
        expect(p[1]).toMatch(/^(transform|opacity)$/);
  });

  it("a button shows the token ring on focus, in either theme; danger gets the ink ring", () => {
    const rule = (sel: string) => {
      for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g))
        if (
          (m[1] ?? "")
            .split(",")
            .map((x) => x.trim())
            .includes(sel)
        )
          return m[2] ?? "";
      return "";
    };
    const focus = rule(".lr-btn.lr-btn:focus-visible");
    expect(focus).toMatch(/box-shadow:\s*var\(--lr-ring\)/);
    expect(focus).toMatch(/outline:\s*2px solid transparent/); // still drawn in forced-colours mode
    expect(rule(".lr-btn.lr-btn--danger:focus-visible")).toMatch(
      /box-shadow:\s*var\(--lr-ring-ink\)/,
    );
  });

  it("every looping animation stops under reduced motion", () => {
    const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toMatch(/\.lr-skeleton::after[\s\S]*animation:\s*none/);
    expect(reduced).toMatch(/\.lr-btn-spinner[\s\S]*animation:\s*none/);
  });

  it("button rules outrank styles.css's global button rules (two classes or more)", () => {
    for (const m of css.matchAll(/([^{}]+)\{/g))
      for (const sel of (m[1] ?? "").split(",").map((x) => x.trim()))
        if (/^\.lr-btn(?![-\w])/.test(sel))
          expect(
            sel.split(/[ >+~]/)[0]?.match(/\.[a-z][\w-]*/g)?.length ?? 0,
            sel,
          ).toBeGreaterThanOrEqual(2);
  });
});
