import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TopBar } from "../src/ui/TopBar.js";

afterEach(cleanup);

const bar = (open: boolean) => (
  <TopBar title="Approvals" menu={{ open, onToggle: () => undefined, controls: "sections" }} />
);
const mark = () =>
  screen.getByRole("button", { name: "Menu" }).querySelector("path")?.getAttribute("d");

describe("TopBar menu button: the mark says what a press does", () => {
  it("closed: three lines; open: a cross, with the same name and aria-expanded true", () => {
    const { rerender } = render(bar(false));
    const closed = mark();
    expect(closed).toBe("M3 5h14M3 10h14M3 15h14");
    rerender(bar(true));
    const button = screen.getByRole("button", { name: "Menu" });
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(mark()).toBe("M5 5l10 10M15 5L5 15");
    expect(button.dataset.open).toBe("true");
    rerender(bar(false));
    expect(mark()).toBe(closed);
    expect(screen.getByRole("button", { name: "Menu" }).dataset.open).toBeUndefined();
  });
});
