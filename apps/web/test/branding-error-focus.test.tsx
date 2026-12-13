import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BrandingSettings } from "../src/BrandingSettings.js";
import type { BrandingApi, ReportBranding, SetReportBranding } from "../src/branding.js";

/**
 * A save the page refuses before sending (WCAG 3.3.1, 2.4.3): the field the reason is about takes
 * the focus, so a keyboard or screen reader user lands on it and hears its reason, as on the
 * wallet form. Two orgs, each with its own server: one org's state never reaches the other.
 */
afterEach(cleanup);

const A: ReportBranding = {
  display_name: "Agency A",
  logo_url: "https://a.example/logo.png",
  accent_color: "#112233",
  footer_text: "Prepared for our client",
  updated_at: "2026-12-08T10:00:00Z",
};
const B: ReportBranding = { ...A, display_name: "Agency B", logo_url: null, footer_text: null };

function fake(start: ReportBranding) {
  const puts: SetReportBranding[] = [];
  const api: BrandingApi = {
    getReportBranding: () => Promise.resolve(structuredClone(start)),
    setReportBranding: (b) => {
      puts.push(structuredClone(b));
      return Promise.resolve({ ...b, updated_at: "2026-12-09T05:00:00Z" });
    },
  };
  return { api, puts };
}
const region = () =>
  within(screen.getByRole("region", { name: "Your brand on the client version" }));
const type = (label: string | RegExp, value: string) => {
  fireEvent.change(region().getByLabelText(label), { target: { value } });
};
const press = () => {
  const button = region().getByRole("button", { name: "Save the branding" });
  button.focus();
  fireEvent.click(button);
};

describe("a refused save puts the focus on the field it is about", () => {
  it.each([
    ["an empty name", A, "Name your client sees", "", "Give the name your client should see."],
    [
      "a footer over 300 characters",
      B,
      /^Footer text/,
      "x".repeat(301),
      "The footer can be at most 300 characters.",
    ],
  ])("%s", async (_, start, label, value, reason) => {
    const server = fake(start);
    render(<BrandingSettings api={server.api} />);
    await region().findByRole("button", { name: "Save the branding" });
    type(label, value);
    press();
    const field = region().getByLabelText(label);
    await waitFor(() => {
      expect(document.activeElement).toBe(field);
    });
    expect(field.getAttribute("aria-invalid")).toBe("true");
    const describedBy = field.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(describedBy)?.textContent).toBe(reason);
    expect(server.puts).toEqual([]);
  });

  it("a valid save sends once, to its own org, and puts the focus on no field", async () => {
    const a = fake(A);
    const b = fake(B);
    render(<BrandingSettings api={a.api} />);
    await region().findByRole("button", { name: "Save the branding" });
    type("Name your client sees", "Agency A, renamed");
    press();
    expect((await region().findByRole("status")).textContent).toContain("Saved.");
    expect(document.activeElement?.matches("input, textarea")).toBe(false);
    expect(a.puts).toHaveLength(1);
    expect(a.puts[0]?.display_name).toBe("Agency A, renamed");
    expect(b.puts).toEqual([]);
  });

  it("typing after a refusal does not pull the focus back", async () => {
    const server = fake(A);
    render(<BrandingSettings api={server.api} />);
    await region().findByRole("button", { name: "Save the branding" });
    type("Name your client sees", "");
    press();
    const name = region().getByLabelText("Name your client sees");
    await waitFor(() => {
      expect(document.activeElement).toBe(name);
    });
    const footer = region().getByLabelText(/^Footer text/);
    footer.focus();
    type(/^Footer text/, "Thanks");
    expect(document.activeElement).toBe(footer);
  });
});
