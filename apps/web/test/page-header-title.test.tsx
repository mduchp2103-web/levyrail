import { cleanup, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PageHeader } from "../src/ui/PageHeader.js";

/**
 * `titleId` and `titleRef` on the shared page header (C5's OK 8004057642): both optional; with
 * neither the h1 is exactly as before. C8's four pages take the header with their own h1 id.
 */
afterEach(cleanup);

describe("PageHeader's titleId and titleRef", () => {
  it("neither: the h1 has no id and no tabIndex", () => {
    render(<PageHeader title="Plain" />);
    const h1 = screen.getByRole("heading", { level: 1, name: "Plain" });
    expect(h1.hasAttribute("id")).toBe(false);
    expect(h1.hasAttribute("tabindex")).toBe(false);
  });

  it("titleId: a region's aria-labelledby resolves to the h1, which stays out of the tab order", () => {
    render(
      <section aria-labelledby="t-id">
        <PageHeader title="Named" titleId="t-id" />
      </section>,
    );
    expect(screen.getByRole("region", { name: "Named" })).toBeTruthy();
    const h1 = screen.getByRole("heading", { level: 1, name: "Named" });
    expect(h1.id).toBe("t-id");
    expect(h1.hasAttribute("tabindex")).toBe(false);
  });

  it("titleRef: the ref is the h1, tabIndex -1, and focus() lands on it", () => {
    const ref = createRef<HTMLHeadingElement>();
    render(<PageHeader title="Focused" titleRef={ref} />);
    const h1 = screen.getByRole("heading", { level: 1, name: "Focused" });
    expect(ref.current).toBe(h1);
    expect(h1.getAttribute("tabindex")).toBe("-1");
    ref.current?.focus();
    expect(document.activeElement).toBe(h1);
  });
});

describe("C8's pages take the shared header (IA v2 (c))", () => {
  it.each([
    ["Members.tsx", "members-title"],
    ["VerifiedRate.tsx", "verified-rate-title"],
    ["WebhookEndpoints.tsx", "webhooks-title"],
    ["Report.tsx", "report-title"],
  ])("%s: no h1 of its own; the header carries its id", (file, id) => {
    const src = readFileSync(join(import.meta.dirname, "..", "src", file), "utf8");
    expect(src).not.toMatch(/<h1[\s>]/);
    expect(src).toContain(`titleId="${id}"`);
  });
});
