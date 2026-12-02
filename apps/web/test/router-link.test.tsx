import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Link, navigate, usePath } from "../src/router.js";

function Shown() {
  return <p data-testid="path">{usePath()}</p>;
}
const path = () => screen.getByTestId("path").textContent;

beforeEach(() => {
  window.history.replaceState(null, "", "/start");
});
afterEach(cleanup);

describe("router: the one Link and navigate of the dashboard", () => {
  it("a plain click moves to the path without a page load, and adds one history entry", () => {
    render(
      <>
        <Shown />
        <Link to="/usage">Usage</Link>
      </>,
    );
    const before = window.history.length;
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    act(() => {
      screen.getByText("Usage").dispatchEvent(click);
    });
    expect(click.defaultPrevented).toBe(true);
    expect(path()).toBe("/usage");
    expect(window.history.length).toBe(before + 1);
  });

  it.each([
    ["ctrl", { ctrlKey: true }],
    ["meta", { metaKey: true }],
    ["shift", { shiftKey: true }],
    ["alt", { altKey: true }],
    ["middle button", { button: 1 }],
  ])("%s-click is left to the browser (new tab and the like)", (_, init) => {
    render(
      <>
        <Shown />
        <Link to="/usage">Usage</Link>
      </>,
    );
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
    screen.getByText("Usage").dispatchEvent(click);
    // The browser needs a real address to open in a new tab.
    expect(screen.getByText("Usage").closest("a")?.getAttribute("href")).toBe("/usage");
    expect(click.defaultPrevented).toBe(false);
    expect(path()).toBe("/start");
  });

  it("going to the path already shown adds no history entry", () => {
    render(<Shown />);
    const before = window.history.length;
    act(() => {
      navigate("/start");
    });
    expect(window.history.length).toBe(before);
    expect(path()).toBe("/start");
  });

  it("replace changes the path and leaves no history entry behind", () => {
    render(<Shown />);
    const before = window.history.length;
    act(() => {
      navigate("/elsewhere", { replace: true });
    });
    expect(path()).toBe("/elsewhere");
    expect(window.history.length).toBe(before);
  });
});
