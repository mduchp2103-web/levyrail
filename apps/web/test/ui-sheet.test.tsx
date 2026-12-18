import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Sheet } from "../src/ui/Sheet.js";

// jsdom has no showModal: the smallest stand-in (open on, open off). Chromium's real behaviour
// (focus kept inside, page inert, Escape) is checked in the PR with Playwright.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});
afterEach(cleanup);

const css = readFileSync(join(import.meta.dirname, "..", "src", "ui", "sheet.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setOpen(true);
        }}
      >
        Edit policy
      </button>
      <Sheet
        open={open}
        onClose={() => {
          setOpen(false);
        }}
        title="Edit policy"
        description="Changes apply to new actions."
      >
        <p>Body</p>
      </Sheet>
    </>
  );
}

describe("Sheet", () => {
  it("opens as a modal dialog named by its title and described by its line", () => {
    render(<Harness />);
    const dialog = document.querySelector("dialog");
    expect(dialog?.open).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Edit policy" }));
    expect(dialog?.open).toBe(true);
    const named = screen.getByRole("dialog", { name: "Edit policy" });
    expect(named.getAttribute("aria-describedby")).toBe(
      screen.getByText("Changes apply to new actions.").id,
    );
  });

  it("Escape asks the caller to close (the dialog does not close itself)", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Edit policy" }));
    const dialog = screen.getByRole("dialog");
    const event = new Event("cancel", { cancelable: true });
    act(() => {
      dialog.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect((dialog as HTMLDialogElement).open).toBe(false);
  });

  it("a press on the backdrop closes it; a press inside the panel does not", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Edit policy" }));
    const dialog = screen.getByRole<HTMLDialogElement>("dialog");
    fireEvent.click(screen.getByText("Body"));
    expect(dialog.open).toBe(true);
    fireEvent.click(dialog);
    expect(dialog.open).toBe(false);
  });

  it("a press that starts in the panel and ends on the backdrop does not close it", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Edit policy" }));
    const dialog = screen.getByRole<HTMLDialogElement>("dialog");
    fireEvent.pointerDown(screen.getByText("Body"));
    fireEvent.click(dialog); // the click lands on the common ancestor, the dialog
    expect(dialog.open).toBe(true);
    fireEvent.pointerDown(dialog);
    fireEvent.click(dialog);
    expect(dialog.open).toBe(false);
  });

  it("if the dialog closes itself, the caller hears it, so it can open again", () => {
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "Edit policy" });
    fireEvent.click(opener);
    const dialog = screen.getByRole<HTMLDialogElement>("dialog");
    // A second Escape in Chrome, or a <form method="dialog"> in the body: the browser closes it.
    act(() => {
      dialog.close();
      dialog.dispatchEvent(new Event("close"));
    });
    expect(dialog.open).toBe(false);
    fireEvent.click(opener);
    expect(dialog.open).toBe(true);
  });

  it("with no children there is no empty body between the head and the foot", () => {
    render(<Sheet open onClose={() => undefined} title="Turn it on?" footer={<p>Foot</p>} />);
    const dialog = screen.getByRole("dialog", { hidden: true });
    expect(dialog.querySelector(".lr-sheet-body")).toBeNull();
    expect(dialog.querySelector(".lr-sheet-foot")).not.toBeNull();
  });

  it("side=start is a drawer from the left; the default is from the right (or the bottom)", () => {
    const { rerender } = render(
      <Sheet open={false} onClose={() => undefined} title="Sections" side="start" />,
    );
    expect(document.querySelector("dialog")?.classList.contains("lr-sheet--start")).toBe(true);
    rerender(<Sheet open={false} onClose={() => undefined} title="Sections" />);
    expect(document.querySelector("dialog")?.classList.contains("lr-sheet--start")).toBe(false);
  });

  it("the close button is named and closes it", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Edit policy" }));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect((document.querySelector("dialog") as HTMLDialogElement).open).toBe(false);
  });
});

describe("sheet.css", () => {
  it("reads tokens only: no raw colour", () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  });

  it("animates transform and opacity only, and not at all under reduced motion", () => {
    for (const m of css.matchAll(/@keyframes[^{]+\{([\s\S]*?)\n\}/g))
      for (const p of (m[1] ?? "").matchAll(/([a-z-]+)\s*:/g))
        expect(p[1]).toMatch(/^(transform|opacity)$/);
    const reduced = css.slice(css.indexOf("prefers-reduced-motion"));
    expect(reduced).toMatch(
      /\.lr-sheet\[open\],\s*\.lr-sheet--start\[open\]\.lr-sheet--start,\s*\.lr-sheet::backdrop\s*\{\s*animation:\s*none/,
    );
  });

  it("the close button is a 44px target and outranks the global button rules", () => {
    const rule = /\.lr-sheet-close\.lr-sheet-close\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/width:\s*var\(--lr-tap-target\)/);
    expect(rule).toMatch(/min-height:\s*var\(--lr-tap-target\)/);
  });
});
