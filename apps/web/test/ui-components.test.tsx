import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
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

  it("while loading: keeps its name, is busy and cannot be pressed again", () => {
    render(
      <Button variant="primary" loading>
        Approve
      </Button>,
    );
    const b = screen.getByRole("button", { name: "Approve" });
    expect(b.getAttribute("aria-busy")).toBe("true");
    expect((b as HTMLButtonElement).disabled).toBe(true);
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
