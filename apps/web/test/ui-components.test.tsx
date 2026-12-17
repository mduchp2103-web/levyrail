import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StatusBadge, statusLabel, statusTone } from "../src/ui/Badge.js";
import { Button, buttonClass } from "../src/ui/Button.js";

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
    expect(screen.getByText("Unknown").closest(".lr-badge--warning")).not.toBeNull();
    cleanup();
    render(<StatusBadge status="PENDING" label="Waiting for approval" />);
    expect(screen.getByText("Waiting for approval")).not.toBeNull();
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
