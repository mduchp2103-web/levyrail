// Walk 11, finding 2 (C12's OK 8035625305): the tab panel is a Tab stop only while nothing in it can
// take the focus, as the ARIA tabs pattern says. Activity's panel holds row links, so a keyboard user
// no longer meets an empty stop before the first row. The check follows the panel's content as it
// loads.
import { act, cleanup, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Tabs } from "../src/ui/Tabs.js";

afterEach(cleanup);

const TABS = [
  { id: "all", label: "All" },
  { id: "failed", label: "Failed" },
];
const panel = () => screen.getByRole("tabpanel");

let show: (on: boolean) => void = () => undefined;
function Loading() {
  const [rows, setRows] = useState(false);
  show = setRows;
  return rows ? <a href="/actions/1">Row 1</a> : <p>Loading…</p>;
}

describe("Tabs: the panel's own Tab stop", () => {
  it("text only: the panel is a Tab stop, so a keyboard user can reach and scroll it", () => {
    render(
      <Tabs label="Activity" tabs={TABS} selected="all" onSelect={() => undefined}>
        <p>Nothing here yet.</p>
      </Tabs>,
    );
    expect(panel().getAttribute("tabindex")).toBe("0");
  });

  it.each([
    ["a link", <a href="/actions/1">Row</a>],
    ["a button", <button type="button">Retry</button>],
    ["a scroll frame", <div tabIndex={0}>table</div>],
  ])("holding %s: the panel is no Tab stop", (_, child) => {
    render(
      <Tabs label="Activity" tabs={TABS} selected="all" onSelect={() => undefined}>
        {child}
      </Tabs>,
    );
    expect(panel().hasAttribute("tabindex")).toBe(false);
  });

  it("a disabled button or a tabIndex -1 element does not count", () => {
    render(
      <Tabs label="Activity" tabs={TABS} selected="all" onSelect={() => undefined}>
        <button type="button" disabled>
          Retry
        </button>
        <h2 tabIndex={-1}>Title</h2>
      </Tabs>,
    );
    expect(panel().getAttribute("tabindex")).toBe("0");
  });

  it("follows the content as it loads and empties", async () => {
    render(
      <Tabs label="Activity" tabs={TABS} selected="all" onSelect={() => undefined}>
        <Loading />
      </Tabs>,
    );
    expect(panel().getAttribute("tabindex")).toBe("0");
    await act(async () => {
      show(true);
      await Promise.resolve();
    });
    expect(panel().hasAttribute("tabindex")).toBe(false);
    await act(async () => {
      show(false);
      await Promise.resolve();
    });
    expect(panel().getAttribute("tabindex")).toBe("0");
  });
});
