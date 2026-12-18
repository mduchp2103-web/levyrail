import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Checklist } from "../src/ui/Checklist.js";
import { EmptyState } from "../src/ui/EmptyState.js";

afterEach(cleanup);

const read = (f: string) =>
  readFileSync(join(import.meta.dirname, "..", "src", "ui", f), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );

describe("EmptyState", () => {
  it("one sentence and one action; the picture is hidden from assistive technology", () => {
    render(
      <EmptyState
        art="receipt"
        message="No receipts yet: the first one appears when an agent's action ends."
        action={<button type="button">Connect an agent</button>}
      />,
    );
    expect(screen.getByText(/No receipts yet/).tagName).toBe("P");
    expect(screen.getAllByRole("button")).toHaveLength(1);
    const art = document.querySelector(".lr-empty-art");
    expect(art?.getAttribute("aria-hidden")).toBe("true");
    expect(art?.getAttribute("focusable")).toBe("false");
  });

  it("without an action there is no empty action box", () => {
    render(<EmptyState message="Nothing is waiting for you." />);
    expect(document.querySelector(".lr-empty-action")).toBeNull();
  });

  it("empty.css: tokens only, the sentence under 70ch", () => {
    const css = read("empty.css");
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    const m = /max-width:\s*(\d+)ch/.exec(css);
    expect(Number(m?.[1])).toBeLessThanOrEqual(70);
  });
});

const STEPS = [
  { id: "key", label: "Create an API key", done: true },
  {
    id: "site",
    label: "Connect a WordPress site",
    done: false,
    action: <a href="/connections">Connect</a>,
  },
  { id: "policy", label: "Set a policy", done: false, action: <a href="/policy">Set</a> },
];

describe("Checklist", () => {
  it("a named section with the count of steps done", () => {
    render(<Checklist title="Set up" steps={STEPS} />);
    const card = screen.getByRole("region", { name: "Set up" });
    expect(within(card).getByText("1 of 3 done")).toBeTruthy();
  });

  it("each step says whether it is done; only the next step is marked", () => {
    render(<Checklist title="Set up" steps={STEPS} />);
    const items = screen.getAllByRole("listitem");
    expect(items.map((li) => li.querySelector(".lr-checklist-label")?.textContent)).toEqual([
      "Done: Create an API key",
      "To do: Connect a WordPress site",
      "To do: Set a policy",
    ]);
    expect(items.filter((li) => li.hasAttribute("data-next"))).toEqual([items[1]]);
  });

  it("a done step shows no action; a step to do shows its own", () => {
    render(
      <Checklist
        title="Set up"
        steps={[
          { id: "a", label: "Done step", done: true, action: <a href="/x">Again</a> },
          ...STEPS.slice(1),
        ]}
      />,
    );
    expect(screen.queryByRole("link", { name: "Again" })).toBeNull();
    expect(screen.getByRole("link", { name: "Connect" }).getAttribute("href")).toBe("/connections");
  });

  it("the bar is drawn by an SVG attribute, never an inline style (CSP style-src 'self')", () => {
    const { container } = render(<Checklist title="Set up" steps={STEPS} />);
    expect(container.querySelector("[style]")).toBeNull();
    expect(container.querySelector(".lr-checklist-fill")?.getAttribute("width")).toBe("33");
  });

  it("no step done: no fill; every step done: the full bar", () => {
    const none = render(<Checklist title="A" steps={STEPS.map((s) => ({ ...s, done: false }))} />);
    expect(none.container.querySelector(".lr-checklist-fill")).toBeNull();
    none.unmount();
    const all = render(<Checklist title="B" steps={STEPS.map((s) => ({ ...s, done: true }))} />);
    expect(all.container.querySelector(".lr-checklist-fill")?.getAttribute("width")).toBe("100");
    expect(all.container.querySelector("[data-next]")).toBeNull();
  });

  it("checklist.css: tokens only; each step one tap target high", () => {
    const css = read("checklist.css");
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    expect(css).toMatch(/\.lr-checklist-step\s*\{[^}]*min-height:\s*var\(--lr-tap-target\)/);
  });
});
