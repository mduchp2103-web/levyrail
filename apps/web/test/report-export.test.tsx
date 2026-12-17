import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Report } from "../src/Report.js";
import { ReportExport } from "../src/ReportExport.js";
import {
  type ExportAnswer,
  exportFilename,
  exportWords,
  readExportResponse,
  type ReportExportApi,
  retryAfterSeconds,
  saveFile,
} from "../src/report-export.js";
import type { MonthlyReport, ReportApi } from "../src/report.js";

afterEach(cleanup);

const MONTH = "2026-12";
const csv = (body = '"action_id"\r\n') =>
  new Response(body, { status: 200, headers: { "Content-Type": "text/csv; charset=utf-8" } });
const problem = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/problem+json", ...headers },
  });

describe("readExportResponse", () => {
  it("a 200 CSV is the file, named from the month asked for, not from the headers", async () => {
    const res = csv();
    res.headers.set("Content-Disposition", 'attachment; filename="evil.exe"');
    const a = await readExportResponse(res, MONTH);
    expect(a.kind).toBe("file");
    if (a.kind !== "file") return;
    expect(a.filename).toBe("levyrail-actions-2026-12.csv");
    expect(await a.blob.text()).toBe('"action_id"\r\n');
  });

  it("a 200 that is not CSV (a proxy's or the static site's page) is not a file", async () => {
    const html = new Response("<!doctype html>", {
      status: 200,
      headers: { "Content-Type": "text/html" },
    });
    expect(await readExportResponse(html, MONTH)).toEqual({ kind: "failed" });
    const none = new Response("x", { status: 200, headers: { "Content-Type": "" } });
    expect(await readExportResponse(none, MONTH)).toEqual({ kind: "failed" });
    const csvish = new Response("x", { status: 200, headers: { "Content-Type": "text/csvx" } });
    expect(await readExportResponse(csvish, MONTH)).toEqual({ kind: "failed" });
  });

  it("422 export_too_large carries the row count", async () => {
    const a = await readExportResponse(
      problem(422, { code: "export_too_large", rows: 61234 }),
      MONTH,
    );
    expect(a).toEqual({ kind: "too_large", rows: 61234 });
  });

  it("422 export_too_large without a readable count is a refusal by its code", async () => {
    for (const rows of ["61234", -1, 1.5, null, undefined]) {
      const a = await readExportResponse(problem(422, { code: "export_too_large", rows }), MONTH);
      expect(a).toEqual({ kind: "refused", status: 422, code: "export_too_large" });
    }
  });

  it("429 reads Retry-After as seconds, and only as seconds", async () => {
    const a = await readExportResponse(
      problem(429, { code: "rate_limited" }, { "Retry-After": "1800" }),
      MONTH,
    );
    expect(a).toEqual({ kind: "rate_limited", retryAfterSeconds: 1800 });
    const b = await readExportResponse(
      problem(429, { code: "rate_limited" }, { "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT" }),
      MONTH,
    );
    expect(b).toEqual({ kind: "rate_limited", retryAfterSeconds: null });
    const c = await readExportResponse(problem(429, {}), MONTH);
    expect(c).toEqual({ kind: "rate_limited", retryAfterSeconds: null });
  });

  it("500, 503 and a non-JSON 4xx are failures; a 4xx with a code is a refusal", async () => {
    expect(await readExportResponse(problem(500, { code: "internal" }), MONTH)).toEqual({
      kind: "failed",
    });
    expect(await readExportResponse(problem(503, { code: "unavailable" }), MONTH)).toEqual({
      kind: "failed",
    });
    expect(await readExportResponse(new Response("<html>", { status: 404 }), MONTH)).toEqual({
      kind: "failed",
    });
    expect(await readExportResponse(problem(403, { code: "csrf_failed" }), MONTH)).toEqual({
      kind: "refused",
      status: 403,
      code: "csrf_failed",
    });
  });

  it("a body that cannot be read is a failure, never a throw", async () => {
    const res = csv();
    vi.spyOn(res, "blob").mockRejectedValue(new TypeError("network"));
    expect(await readExportResponse(res, MONTH)).toEqual({ kind: "failed" });
  });
});

describe("helpers", () => {
  it("exportFilename takes a YYYY-MM month only", () => {
    expect(exportFilename("2027-01")).toBe("levyrail-actions-2027-01.csv");
    for (const bad of ["2027-13", "2027-1", "../x", "2027-01\r\n"])
      expect(() => exportFilename(bad)).toThrow();
  });

  it("retryAfterSeconds", () => {
    expect(retryAfterSeconds("0")).toBe(0);
    expect(retryAfterSeconds(" 60 ")).toBe(60);
    expect(retryAfterSeconds(null)).toBeNull();
    expect(retryAfterSeconds("-5")).toBeNull();
    expect(retryAfterSeconds("1e3")).toBeNull();
  });

  it("the words of AC-S4, and no claim of AC-S5/S6", () => {
    const all: Exclude<ExportAnswer, { kind: "file" }>[] = [
      { kind: "too_large", rows: 61234 },
      { kind: "rate_limited", retryAfterSeconds: 1800 },
      { kind: "rate_limited", retryAfterSeconds: 1 },
      { kind: "rate_limited", retryAfterSeconds: 61 },
      { kind: "rate_limited", retryAfterSeconds: null },
      { kind: "failed" },
      { kind: "refused", status: 403, code: "csrf_failed" },
      { kind: "refused", status: 403, code: "insufficient_role" },
      { kind: "refused", status: 403, code: "session_required" },
      { kind: "refused", status: 400, code: "validation_failed" },
      { kind: "refused", status: 409, code: "session_changed" },
    ];
    const words = all.map(exportWords);
    expect(words).toEqual([
      "This month has 61,234 rows; the limit is 50,000. Nothing was downloaded.",
      "Too many downloads for now. Try again in 30 minutes. Nothing was downloaded.",
      "Too many downloads for now. Try again in 1 second. Nothing was downloaded.",
      "Too many downloads for now. Try again in 2 minutes. Nothing was downloaded.",
      "Too many downloads for now. Try again later. Nothing was downloaded.",
      "Nothing was downloaded.",
      "This page is out of date. Reload it, then try again. Nothing was downloaded.",
      "Only an admin or an owner can download the CSV. Nothing was downloaded.",
      "Sign in again to download the CSV. Nothing was downloaded.",
      "This month cannot be exported. Nothing was downloaded.",
      "Refused (session_changed). Nothing was downloaded.",
    ]);
    for (const w of words) expect(w).not.toMatch(/audit|certif|complian|sent|received/i);
  });

  it("saveFile hands the file to the browser as a download and releases it later", () => {
    vi.useFakeTimers();
    try {
      const create = vi.fn(() => "blob:x");
      const revoke = vi.fn();
      vi.stubGlobal(
        "URL",
        Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke }),
      );
      const clicked: { href: string; download: string }[] = [];
      const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
        this: HTMLAnchorElement,
      ) {
        clicked.push({ href: this.href, download: this.download });
      });
      saveFile(new Blob(["a"]), "levyrail-actions-2026-12.csv");
      expect(clicked).toEqual([{ href: "blob:x", download: "levyrail-actions-2026-12.csv" }]);
      expect(document.querySelector("a[download]")).toBeNull();
      expect(revoke).not.toHaveBeenCalled();
      vi.advanceTimersByTime(40_000);
      expect(revoke).toHaveBeenCalledWith("blob:x");
      click.mockRestore();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

function deferred<T>() {
  let resolve: (v: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const button = () => screen.getByRole("button", { name: "Download CSV for this month" });
const statusText = () => screen.getByRole("status").textContent;

describe("ReportExport", () => {
  it("states what the file is, without a claim (AC-S5)", () => {
    const api: ReportExportApi = { exportMonth: vi.fn() };
    const { container } = render(<ReportExport api={api} month={MONTH} />);
    const text = container.textContent;
    expect(text).toContain("extract of this report");
    expect(text).toContain("micro-units (millionths");
    expect(text).not.toMatch(/audit|certif|complian/i);
  });

  it("a file is saved; the page says it was handed to the browser, nothing more", async () => {
    const blob = new Blob(["x"]);
    const exportMonth = vi.fn(() =>
      Promise.resolve<ExportAnswer>({ kind: "file", blob, filename: exportFilename(MONTH) }),
    );
    const save = vi.fn();
    render(<ReportExport api={{ exportMonth }} month={MONTH} save={save} />);
    await act(async () => {
      fireEvent.click(button());
      await Promise.resolve();
    });
    expect(exportMonth).toHaveBeenCalledWith(MONTH);
    expect(save).toHaveBeenCalledWith(blob, "levyrail-actions-2026-12.csv");
    expect(statusText()).toBe("levyrail-actions-2026-12.csv was handed to this browser to save.");
    expect(statusText()).not.toMatch(/sent|received|delivered/i);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("two clicks in one turn ask once; the button stays focusable while it works", async () => {
    const d = deferred<ExportAnswer>();
    const exportMonth = vi.fn(() => d.promise);
    render(<ReportExport api={{ exportMonth }} month={MONTH} save={vi.fn()} />);
    button().focus();
    act(() => {
      fireEvent.click(button());
      fireEvent.click(button());
    });
    expect(exportMonth).toHaveBeenCalledTimes(1);
    expect(statusText()).toBe("Preparing the file for 2026-12…");
    expect(button().getAttribute("aria-disabled")).toBe("true");
    expect(button().hasAttribute("disabled")).toBe(false);
    expect(document.activeElement).toBe(button());
    await act(async () => {
      d.resolve({ kind: "failed" });
      await d.promise;
    });
    expect(button().getAttribute("aria-disabled")).toBe("false");
    await act(async () => {
      fireEvent.click(button());
      await Promise.resolve();
    });
    expect(exportMonth).toHaveBeenCalledTimes(2);
  });

  it("a refusal is shown, nothing is saved, and the old success line goes", async () => {
    const answers: ExportAnswer[] = [
      { kind: "file", blob: new Blob(["x"]), filename: exportFilename(MONTH) },
      { kind: "too_large", rows: 50001 },
    ];
    const exportMonth = vi.fn(() =>
      Promise.resolve(answers.shift() ?? ({ kind: "failed" } as const)),
    );
    const save = vi.fn();
    render(<ReportExport api={{ exportMonth }} month={MONTH} save={save} />);
    for (let i = 0; i < 2; i++)
      await act(async () => {
        fireEvent.click(button());
        await Promise.resolve();
      });
    expect(save).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert").textContent).toBe(
      "This month has 50,001 rows; the limit is 50,000. Nothing was downloaded.",
    );
    expect(statusText()).toBe("");
  });

  it("an API that throws anyway is 'Nothing was downloaded.'", async () => {
    const exportMonth = vi.fn(() => Promise.reject(new Error("boom")));
    const save = vi.fn();
    render(<ReportExport api={{ exportMonth }} month={MONTH} save={save} />);
    await act(async () => {
      fireEvent.click(button());
      await Promise.resolve();
    });
    expect(screen.getByRole("alert").textContent).toBe("Nothing was downloaded.");
    expect(save).not.toHaveBeenCalled();
  });

  it("no file appears after the person has left the page", async () => {
    const d = deferred<ExportAnswer>();
    const save = vi.fn();
    const { unmount } = render(
      <ReportExport api={{ exportMonth: () => d.promise }} month={MONTH} save={save} />,
    );
    act(() => {
      fireEvent.click(button());
    });
    unmount();
    await act(async () => {
      d.resolve({ kind: "file", blob: new Blob(["x"]), filename: exportFilename(MONTH) });
      await d.promise;
    });
    expect(save).not.toHaveBeenCalled();
  });
});

describe("Report: who sees the button (AC-S3)", () => {
  const empty: MonthlyReport = {
    month: MONTH,
    generated_at: "2026-12-17T00:00:00Z",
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
    budget: [],
    rows: [],
  } as unknown as MonthlyReport;
  const reportApi: ReportApi = { getReport: () => Promise.resolve(empty) };
  const now = () => new Date("2026-12-17T12:00:00Z");

  for (const [role, shown] of [
    ["owner", true],
    ["admin", true],
    ["approver", false],
    ["viewer", false],
    [null, false],
  ] as const) {
    it(`${String(role)}: ${shown ? "shown" : "not shown"}`, async () => {
      const exportMonth = vi.fn();
      render(<Report api={reportApi} now={now} exporter={{ api: { exportMonth }, role }} />);
      await screen.findByText(/counted at/);
      expect(screen.queryByRole("button", { name: "Download CSV for this month" }) !== null).toBe(
        shown,
      );
      expect(exportMonth).not.toHaveBeenCalled();
    });
  }

  it("no exporter: no button", async () => {
    render(<Report api={reportApi} now={now} />);
    await screen.findByText(/counted at/);
    expect(screen.queryByRole("button", { name: "Download CSV for this month" })).toBeNull();
  });

  it("the button exports the month the page shows", async () => {
    const exportMonth = vi.fn(() => Promise.resolve<ExportAnswer>({ kind: "failed" }));
    render(<Report api={reportApi} now={now} exporter={{ api: { exportMonth }, role: "admin" }} />);
    await screen.findByText(/counted at/);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "2026-11" } });
    await act(async () => {
      fireEvent.click(button());
      await Promise.resolve();
    });
    expect(exportMonth).toHaveBeenCalledWith("2026-11");
  });
});
