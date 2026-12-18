import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Tabs } from "../src/ui/Tabs.js";

afterEach(cleanup);

describe("Tabs: edges (C7 nits on #1722)", () => {
  it("a selected id that is not a tab: the first tab is in the Tab order and labels the panel", () => {
    render(
      <Tabs
        label="Activity"
        tabs={[
          { id: "all", label: "All" },
          { id: "failed", label: "Failed" },
        ]}
        selected="gone"
        onSelect={() => undefined}
      >
        <p>panel</p>
      </Tabs>,
    );
    const [first, second] = screen.getAllByRole("tab");
    expect(first?.tabIndex).toBe(0);
    expect(second?.tabIndex).toBe(-1);
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(first?.id);
    expect(first?.getAttribute("aria-controls")).toBe(screen.getByRole("tabpanel").id);
  });

  it("ids with quotes or backslashes still move the focus", () => {
    const tabs = [
      { id: 'a"1', label: "One" },
      { id: "b\\2", label: "Two" },
    ];
    function Demo() {
      const [s, setS] = useState(tabs[0]?.id ?? "");
      return (
        <Tabs label="Odd" tabs={tabs} selected={s} onSelect={setS}>
          <p>{s}</p>
        </Tabs>
      );
    }
    render(<Demo />);
    const one = screen.getByRole("tab", { name: "One" });
    one.focus();
    fireEvent.keyDown(one, { key: "ArrowRight" });
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Two" }));
  });
});
