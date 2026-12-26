import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LineChart, SpendChart, VerdictBars, lineSegments } from "../src/v3/charts.js";
import {
  DataTable,
  Dialog,
  ErrorNotice,
  Field,
  FilterChips,
  PageHead,
  Status,
  useInPlaceConfirm,
} from "../src/v3/parts.js";

/** The web-v3 shared parts (C12's sheet bff850a1c). */
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});
function narrow(on: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: on && query === "(max-width: 640px)",
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}

describe("page head", () => {
  it("is one h1, one context line and the primary action", () => {
    render(
      <PageHead
        title="Receipts"
        context="Last 30 days · times in UTC"
        primary={<button>Export</button>}
      />,
    );
    expect(screen.getByRole("heading", { level: 1, name: "Receipts" })).toBeTruthy();
    expect(screen.getByText("Last 30 days · times in UTC")).toBeTruthy();
  });
});

type R = { id: string; name: string; cost: string };
const rows: R[] = [
  { id: "1", name: "Published “Opening hours”", cost: "0.03 USD" },
  { id: "2", name: "Refund 12.00 EUR", cost: "pending" },
];
const table = (rs: R[] | undefined, busy = false) => (
  <DataTable<R>
    caption="Receipts"
    columns={[
      { key: "n", header: "Action", cell: (r) => r.name, full: (r) => r.name },
      { key: "c", header: "Cost", width: "96px", align: "end", cell: (r) => r.cost },
    ]}
    rows={rs}
    rowKey={(r) => r.id}
    rowHref={(r) => `/actions/${r.id}`}
    rowName={(r) => r.name}
    listRow={(r) => ({ title: r.name, trailing: r.cost })}
    empty={<p>No receipts yet</p>}
    busy={busy}
  />
);

describe("table", () => {
  it("is fixed columns with one link a row, named by its key text", () => {
    narrow(false);
    render(table(rows));
    const t = screen.getByRole("table", { name: "Receipts" });
    expect(t.querySelectorAll("col")[1]?.getAttribute("style")).toContain("96px");
    const link = within(t).getByRole("link", { name: "Refund 12.00 EUR" });
    expect(link.getAttribute("href")).toBe("/actions/2");
  });

  it("a press anywhere on the row opens it", () => {
    narrow(false);
    render(table(rows));
    fireEvent.click(screen.getByText("pending"));
    expect(window.location.pathname).toBe("/actions/2");
  });

  it("loading rows are hidden at the final size; empty says what will appear", () => {
    narrow(false);
    const { rerender } = render(table(undefined));
    const t = screen.getByRole("table");
    expect(t.getAttribute("aria-busy")).toBe("true");
    expect(t.querySelectorAll("tbody tr[aria-hidden='true']")).toHaveLength(5);
    rerender(table([]));
    expect(screen.getByText("No receipts yet")).toBeTruthy();
  });

  it("kept rows stay, dimmed, while busy", () => {
    narrow(false);
    render(table(rows, true));
    expect(screen.getByRole("table").getAttribute("aria-busy")).toBe("true");
    expect(screen.getByText("0.03 USD")).toBeTruthy();
  });

  it("at 640px or less it is list rows, never a stack of labelled lines", () => {
    narrow(true);
    render(table(rows));
    expect(screen.queryByRole("table")).toBeNull();
    const list = screen.getByRole("list", { name: "Receipts" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(within(list).getByRole("link", { name: "Refund 12.00 EUR" }).getAttribute("href")).toBe(
      "/actions/2",
    );
  });
});

describe("status", () => {
  it("is a word with a tone, never the enum", () => {
    render(<Status tone="success">Verified</Status>);
    expect(screen.getByText("Verified").getAttribute("data-tone")).toBe("success");
  });
});

describe("filter", () => {
  it("lives in the address; the first option is no parameter", () => {
    window.history.replaceState(null, "", "/receipts?page=2");
    render(
      <FilterChips
        label="Verdict"
        param="verdict"
        options={[
          { value: "all", label: "All", count: 56 },
          { value: "unknown", label: "Unknown", count: 1 },
        ]}
      />,
    );
    expect(screen.getByRole("button", { name: "All 56" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Unknown 1" }));
    expect(window.location.search).toBe("?page=2&verdict=unknown");
    expect(screen.getByRole("button", { name: "Unknown 1" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "All 56" }));
    expect(window.location.search).toBe("?page=2");
  });
});

describe("error", () => {
  it("says what failed, that kept data stays, and the request id", () => {
    const retry = vi.fn();
    render(<ErrorNotice what="receipts" kept requestId="7f3a" onRetry={retry} />);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Could not load receipts");
    expect(alert.textContent).toContain("still shown below");
    expect(alert.textContent).toContain("req 7f3a");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledOnce();
  });
});

describe("form field", () => {
  it("names the field, describes it by the hint and the error", () => {
    render(
      <Field label="Webhook URL" hint="Where events go." error="Use an https:// address.">
        {(p) => <input {...p} defaultValue="http://hooks.example" />}
      </Field>,
    );
    const input = screen.getByRole("textbox", { name: "Webhook URL" });
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const ids = (input.getAttribute("aria-describedby") ?? "").split(" ");
    expect(ids.map((id) => document.getElementById(id)?.textContent)).toEqual([
      "Where events go.",
      "Use an https:// address.",
    ]);
  });
});

describe("dialog and in-place confirm", () => {
  it("the dialog's buttons name the act; Escape keeps", () => {
    const act = vi.fn();
    const keep = vi.fn();
    render(
      <Dialog title="Revoke the key “Support agent”?" act="Revoke key" onAct={act} onKeep={keep}>
        Calls with this key fail at once.
      </Dialog>,
    );
    const d = document.querySelector("dialog") as HTMLDialogElement;
    fireEvent(d, new Event("cancel", { cancelable: true }));
    expect(keep).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Revoke key", hidden: true }));
    expect(act).toHaveBeenCalledOnce();
  });

  function Reject({ send }: { send: () => void }) {
    const c = useInPlaceConfirm();
    return (
      <div>
        <button
          type="button"
          onClick={(e) => {
            c.ask(e.currentTarget);
          }}
        >
          Reject
        </button>
        {c.confirm({ question: "Reject refund 2,500.00 EUR?", act: "Yes, reject", onAct: send })}
      </div>
    );
  }
  it("the first press sends nothing; the act sends; Escape goes back to the button", () => {
    const send = vi.fn();
    render(<Reject send={send} />);
    const first = screen.getByRole("button", { name: "Reject" });
    fireEvent.click(first);
    expect(send).not.toHaveBeenCalled();
    const yes = screen.getByRole("button", { name: "Yes, reject" });
    expect(document.activeElement).toBe(yes);
    fireEvent.keyDown(yes, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Yes, reject" })).toBeNull();
    expect(document.activeElement).toBe(first);
    fireEvent.click(first);
    fireEvent.click(screen.getByRole("button", { name: "Yes, reject" }));
    expect(send).toHaveBeenCalledOnce();
  });
});

describe("charts", () => {
  it("a gap in the data is a gap in the line, never a zero", () => {
    expect(lineSegments([1, 2, null, 3, 4], 56)).toHaveLength(2);
    expect(lineSegments([1, 2, 0, 3, 4], 56)).toHaveLength(1);
  });

  it("with no data the place says so in words; the drawing is hidden, a table holds the numbers", () => {
    const days = ["2026-12-20", "2026-12-21"];
    const { rerender } = render(
      <LineChart title="Actions, 7 days" days={days} values={[null, null]} />,
    );
    expect(screen.getByText("No data yet")).toBeTruthy();
    rerender(<LineChart title="Actions, 7 days" days={days} values={[3, null]} />);
    expect(screen.queryByText("No data yet")).toBeNull();
    expect(document.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    const t = screen.getByRole("table", { name: "Actions, 7 days" });
    expect(within(t).getByRole("row", { name: "20 Dec 3" })).toBeTruthy();
    expect(within(t).getByRole("row", { name: "21 Dec no data" })).toBeTruthy();
  });

  it("verdict bars: pressing a day filters to it", () => {
    const pick = vi.fn();
    render(
      <VerdictBars
        title="Verdicts a day"
        days={[{ day: "2026-12-25", counts: { verified: 5, observed: 1, unknown: 1 } }, null]}
        onPick={pick}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "25 Dec" }));
    expect(pick).toHaveBeenCalledWith("2026-12-25");
    const t = screen.getByRole("table", { name: "Verdicts a day" });
    expect(within(t).getByRole("row", { name: "25 Dec 5 1 0 1" })).toBeTruthy();
  });

  it("spend keeps money in micro-units and names held and the limit", () => {
    const format = (m: bigint) => `${(m / 10_000n).toString()} cents`;
    render(
      <SpendChart
        title="Spent this month"
        days={["2026-12-01", "2026-12-02"]}
        spent={[100_000n, 1_240_000n]}
        held={250_000n}
        limit={50_000_000n}
        format={format}
      />,
    );
    const t = screen.getByRole("table", { name: "Spent this month" });
    expect(within(t).getByRole("row", { name: "Held, not settled yet 25 cents" })).toBeTruthy();
    expect(within(t).getByRole("row", { name: "Limit 5000 cents" })).toBeTruthy();
    expect(document.querySelector(".v3-limit")).not.toBeNull();
    expect(document.querySelector(".v3-held")).not.toBeNull();
  });
});

describe("spend meter", () => {
  it("widths come from micro-units, capped at the limit; the drawing is hidden", async () => {
    const { share, SpendMeter } = await import("../src/v3/charts.js");
    expect(share(1_240_000n, 50_000_000n)).toBe(24);
    expect(share(60_000_000n, 50_000_000n)).toBe(1000);
    expect(share(1n, 0n)).toBe(0);
    render(<SpendMeter spent={45_000_000n} held={10_000_000n} limit={50_000_000n} />);
    const m = document.querySelector(".v3-meter") as HTMLElement;
    expect(m.getAttribute("aria-hidden")).toBe("true");
    expect(m.hasAttribute("data-over")).toBe(true);
    expect((m.querySelector(".v3-meter-held") as HTMLElement).style.width).toBe("10%");
  });
});
