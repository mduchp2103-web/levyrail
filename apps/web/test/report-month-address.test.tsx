import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Report } from "../src/Report.js";
import type { MonthlyReport, ReportApi } from "../src/report.js";

/** C5 walk 5 #12: the month is kept in the address, so a reload or a shared link keeps it. */
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

const DEC_8 = () => new Date("2026-12-08T10:00:00Z");
const empty = (month: string): MonthlyReport => ({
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

function open(address: string) {
  window.history.replaceState(null, "", address);
  const asked: (string | undefined)[] = [];
  const api: ReportApi = {
    getReport: (m) => {
      asked.push(m);
      return Promise.resolve(empty(m ?? "2026-12"));
    },
  };
  render(<Report api={api} now={DEC_8} />);
  return asked;
}

const picker = () => screen.getByRole<HTMLSelectElement>("combobox", { name: /Month/ });

describe("the month in the address", () => {
  it("/reports?month=2026-10 opens October", () => {
    const asked = open("/reports?month=2026-10");
    expect(picker().value).toBe("2026-10");
    expect(asked).toEqual(["2026-10"]);
  });

  it("a month the picker does not offer is this month", () => {
    const asked = open("/reports?month=2019-01");
    expect(picker().value).toBe("2026-12");
    expect(asked).toEqual(["2026-12"]);
  });

  it("choosing a month writes it, without a new history step; this month is the bare address", () => {
    open("/reports");
    const steps = window.history.length;
    fireEvent.change(picker(), { target: { value: "2026-11" } });
    expect(window.location.search).toBe("?month=2026-11");
    fireEvent.change(picker(), { target: { value: "2026-12" } });
    expect(window.location.search).toBe("");
    expect(window.history.length).toBe(steps);
  });

  it("rendered at another path, it neither reads nor writes the address", () => {
    window.history.replaceState(null, "", "/elsewhere?month=2026-10");
    const api: ReportApi = { getReport: (m) => Promise.resolve(empty(m ?? "2026-12")) };
    render(<Report api={api} now={DEC_8} />);
    expect(picker().value).toBe("2026-12");
    fireEvent.change(picker(), { target: { value: "2026-11" } });
    expect(window.location.search).toBe("?month=2026-10");
  });
});
