import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { BrandingApi, ReportBranding } from "../src/branding.js";
import { ClientReport } from "../src/ClientReport.js";
import { Report } from "../src/Report.js";
import type { MonthlyReport, ReportApi } from "../src/report.js";

/**
 * C5 walk 8, W8-1: the client version shows the month chosen on Reports, and "Back to the report"
 * returns to it, so an agency never prints another month than the one it picked. Two workspaces.
 */
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

const DEC_8 = () => new Date("2026-12-08T10:00:00Z");
const report = (month: string): MonthlyReport => ({
  month,
  generated_at: `${month}-28T12:00:00Z`,
  totals: {
    proposed: 0,
    approved_by_person: 0,
    refused_by_person: 0,
    refused_by_policy: 0,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    in_progress: 0,
    succeeded_by_evidence: { verified: 0, observed: 0, self_reported: 0 },
  },
  cost: [],
  x402_payments: [],
  budget: null,
  rows: [],
  more: false,
});
const brand = (name: string): ReportBranding => ({
  display_name: name,
  logo_url: null,
  accent_color: null,
  footer_text: null,
  updated_at: "2026-12-01T09:00:00Z",
});
const api = (name: string, asked: (string | undefined)[] = []): ReportApi & BrandingApi => ({
  getReport: (m) => {
    asked.push(m);
    return Promise.resolve(report(m ?? "2026-12"));
  },
  getReportBranding: () => Promise.resolve(brand(name)),
  setReportBranding: () => Promise.reject(new Error("not used")),
});

describe("Reports → the client version keeps the month", () => {
  it("on November, Client version opens November; on this month, the bare address", async () => {
    window.history.replaceState(null, "", "/reports?month=2026-11");
    render(<Report api={api("Agency A")} branding={api("Agency A")} now={DEC_8} />);
    const link = await screen.findByRole("link", { name: "Client version" });
    expect(link.getAttribute("href")).toBe("/report/client?month=2026-11");
    fireEvent.change(screen.getByRole("combobox", { name: /Month/ }), {
      target: { value: "2026-12" },
    });
    expect(link.getAttribute("href")).toBe("/report/client");
  });
});

describe("the client version reads the month and takes it back", () => {
  it.each(["Agency A", "Agency B"])(
    "%s: /report/client?month=2026-11 is November",
    async (name) => {
      window.history.replaceState(null, "", "/report/client?month=2026-11");
      const asked: (string | undefined)[] = [];
      render(<ClientReport api={api(name, asked)} now={DEC_8} />);
      await waitFor(() => {
        expect(document.title).toBe(`${name}, report 2026-11`);
      });
      expect(asked).toEqual(["2026-11"]);
      const back = screen.getByRole("link", { name: "Back to the report" });
      expect(back.getAttribute("href")).toBe("/reports?month=2026-11");
    },
  );

  it("a month changed here is written to the address and taken back", async () => {
    window.history.replaceState(null, "", "/report/client");
    render(<ClientReport api={api("Agency A")} now={DEC_8} />);
    const picker = await screen.findByRole("combobox", { name: /Month/ });
    const steps = window.history.length;
    fireEvent.change(picker, { target: { value: "2026-10" } });
    expect(window.location.search).toBe("?month=2026-10");
    expect(window.history.length).toBe(steps);
    expect(screen.getByRole("link", { name: "Back to the report" }).getAttribute("href")).toBe(
      "/reports?month=2026-10",
    );
  });

  it("a month the picker does not offer is this month", async () => {
    window.history.replaceState(null, "", "/report/client?month=2019-01");
    const asked: (string | undefined)[] = [];
    render(<ClientReport api={api("Agency A", asked)} now={DEC_8} />);
    await screen.findByRole("combobox", { name: /Month/ });
    expect(asked).toEqual(["2026-12"]);
  });
});
