import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Tabs } from "../src/ui/Tabs.js";

afterEach(cleanup);

const TABS = [
  { id: "all", label: "All" },
  { id: "waiting", label: "Waiting", count: 3 },
  { id: "verified", label: "Verified" },
  { id: "failed", label: "Failed", count: 0 },
];

function Demo({ start = "all" }: { start?: string }) {
  const [selected, setSelected] = useState(start);
  return (
    <Tabs label="Activity" tabs={TABS} selected={selected} onSelect={setSelected}>
      <p>Showing {selected}</p>
    </Tabs>
  );
}

describe("Tabs (WAI-ARIA tabs pattern)", () => {
  it("a named tablist of tabs; the selected one is marked and alone in the Tab order", () => {
    render(<Demo start="waiting" />);
    const list = screen.getByRole("tablist", { name: "Activity" });
    const tabs = screen.getAllByRole("tab");
    expect(list.contains(tabs[0] ?? null)).toBe(true);
    expect(tabs.map((t) => t.getAttribute("aria-selected"))).toEqual([
      "false",
      "true",
      "false",
      "false",
    ]);
    expect(tabs.map((t) => t.tabIndex)).toEqual([-1, 0, -1, -1]);
  });

  it("the panel is labelled by the selected tab and named in its aria-controls", () => {
    render(<Demo start="verified" />);
    const panel = screen.getByRole("tabpanel");
    const tab = screen.getByRole("tab", { name: "Verified" });
    expect(panel.getAttribute("aria-labelledby")).toBe(tab.id);
    expect(tab.getAttribute("aria-controls")).toBe(panel.id);
    expect(panel.textContent).toBe("Showing verified");
  });

  it("a count is part of the tab's name; zero is shown, not hidden", () => {
    render(<Demo />);
    expect(screen.getByRole("tab", { name: "Waiting, 3" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Failed, 0" })).toBeTruthy();
  });

  it("click selects", () => {
    render(<Demo />);
    fireEvent.click(screen.getByRole("tab", { name: "Verified" }));
    expect(screen.getByRole("tabpanel").textContent).toBe("Showing verified");
  });

  it("arrows move and select, wrapping; Home and End go to the ends", () => {
    render(<Demo />);
    const all = screen.getByRole("tab", { name: "All" });
    all.focus();
    fireEvent.keyDown(all, { key: "ArrowRight" });
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Waiting, 3" }));
    expect(screen.getByRole("tabpanel").textContent).toBe("Showing waiting");
    fireEvent.keyDown(document.activeElement as Element, { key: "End" });
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Failed, 0" }));
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowRight" });
    expect(document.activeElement).toBe(all);
    fireEvent.keyDown(all, { key: "ArrowLeft" });
    expect(screen.getByRole("tabpanel").textContent).toBe("Showing failed");
    fireEvent.keyDown(document.activeElement as Element, { key: "Home" });
    expect(screen.getByRole("tabpanel").textContent).toBe("Showing all");
  });

  it("other keys do nothing", () => {
    render(<Demo />);
    const all = screen.getByRole("tab", { name: "All" });
    all.focus();
    fireEvent.keyDown(all, { key: "ArrowDown" });
    expect(document.activeElement).toBe(all);
    expect(screen.getByRole("tabpanel").textContent).toBe("Showing all");
  });
});
