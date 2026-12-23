// "Verify online" on the client version (ADR-031 §2.4): a row with a public id shows its QR and a
// link under it, both to `<this origin>/r/<public_id>`, with one fixed line above the table. §2.5
// (a), decided 21/12: the same on every plan, read or not; only the href and the QR carry the app
// origin, and the visible text never names Levyrail. A row without a public id shows nothing.
// Two workspaces (rule 16).
import { cleanup, render, screen } from "@testing-library/react";
import jsQR from "jsqr";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ReportBranding } from "../src/branding.js";
import { ClientReport } from "../src/ClientReport.js";
import type { Usage } from "../src/planned-account.js";
import type { MonthlyReport } from "../src/report.js";

afterEach(cleanup);

const NOTE = "Links open each receipt as it is now; a receipt withdrawn later no longer opens.";
type Row = MonthlyReport["rows"][number] & { readonly public_id?: string | null };

const brand = (name: string): ReportBranding => ({
  display_name: name,
  logo_url: null,
  accent_color: null,
  footer_text: name,
  updated_at: "2026-12-01T00:00:00Z",
});
const row = (n: number, publicId: string | null | undefined): Row => ({
  action_id: `00000000-0000-4000-8000-00000000000${String(n)}`,
  created_at: "2026-12-03T10:00:00Z",
  type: `type.${String(n)}`,
  target: "site.example",
  agent_name: "agent",
  policy_decision: "ALLOW",
  approval: null,
  outcome: "SUCCEEDED",
  evidence_level: "verified",
  settled_by_customer: false,
  cost: { state: "not_applicable", amount: null },
  ...(publicId === undefined ? {} : { public_id: publicId }),
});
const report = (rows: readonly Row[]): MonthlyReport => ({
  month: "2026-12",
  generated_at: "2026-12-08T12:00:00Z",
  totals: {
    proposed: rows.length,
    approved_by_person: 0,
    refused_by_person: 0,
    refused_by_policy: 0,
    succeeded: rows.length,
    failed: 0,
    unknown: 0,
    in_progress: 0,
    succeeded_by_evidence: { verified: rows.length, observed: 0, self_reported: 0 },
  },
  cost: [],
  x402_payments: [],
  budget: null,
  rows: rows as MonthlyReport["rows"],
  more: false,
});
const usage = (plan: string): Usage => ({
  plan,
  day: "2026-12-08",
  actions: { limit: 100, used: 1, remaining: 99, resets_at: "2026-12-09T00:00:00Z" },
});

const WORKSPACES = [
  { name: "Agency A", ids: ["AAAAAAAAAAAAAAAAAAAAAA", "abcdefghijk_lmnop-qrsw"] },
  { name: "Agency B", ids: ["zzzzzzzzzzzzzzzzzzzzzQ", "0123456789-_ABCDEFGHIg"] },
] as const;

async function show(
  name: string,
  rows: readonly Row[],
  getUsage?: () => Promise<Usage>,
  origin?: string,
) {
  render(
    <ClientReport
      {...(origin === undefined ? {} : { origin })}
      api={{
        getReport: () => Promise.resolve(report(rows)),
        getReportBranding: () => Promise.resolve(brand(name)),
        setReportBranding: () => Promise.reject(new Error("not on this page")),
        ...(getUsage === undefined ? {} : { getUsage }),
      }}
      now={() => new Date("2026-12-08T23:30:00Z")}
    />,
  );
  await screen.findByText("type.1");
}
const settle = () => new Promise<void>((r) => setTimeout(r, 0));
const free = () => Promise.resolve(usage("free"));

/** Decode the QR's SVG path, drawn at 4 px a module, back to its text. */
function decode(svg: Element): string | null {
  const box = (svg.getAttribute("viewBox") ?? "").split(" ").map(Number);
  const n = box[2] ?? 0;
  const px = 4;
  const w = n * px;
  const data = new Uint8ClampedArray(w * w * 4).fill(255);
  const d = svg.querySelector("path")?.getAttribute("d") ?? "";
  for (const m of d.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) {
    const c = Number(m[1]);
    const r = Number(m[2]);
    for (let y = r * px; y < (r + 1) * px; y++)
      for (let x = c * px; x < (c + 1) * px; x++)
        data.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 3);
  }
  return jsQR(data, w, w)?.data ?? null;
}

describe("Verify online on the client version", () => {
  for (const ws of WORKSPACES) {
    it(`${ws.name}, free plan: each public row has a QR and a link to the same /r page`, async () => {
      await show(ws.name, [row(1, ws.ids[0]), row(2, ws.ids[1])], free);
      const links = await screen.findAllByRole("link", { name: "Verify online" });
      const urls = ws.ids.map((id) => `${window.location.origin}/r/${id}`);
      expect(links.map((a) => a.getAttribute("href"))).toEqual(urls);
      const codes = screen.getAllByRole("img", { name: "QR code of this receipt's public page" });
      expect(codes.map(decode)).toEqual(urls);
      expect(screen.getAllByText(NOTE)).toHaveLength(1);
      expect(screen.getByRole("columnheader", { name: "Verify online" })).toBeTruthy();
    });

    it(`${ws.name}, free plan: a row without a public id shows nothing in that column`, async () => {
      await show(ws.name, [row(1, ws.ids[0]), row(2, null), row(3, undefined)], free);
      await screen.findByText(NOTE);
      expect(screen.getAllByRole("link", { name: "Verify online" })).toHaveLength(1);
      expect(screen.getAllByRole("img", { name: /QR code/ })).toHaveLength(1);
      expect(document.body.textContent).not.toMatch(/not public/i);
    });

    it(`${ws.name}, a paid plan: the same link, code and line (§2.5 (a))`, async () => {
      await show(ws.name, [row(1, ws.ids[0])], () => Promise.resolve(usage("plan_2")));
      const link = await screen.findByRole("link", { name: "Verify online" });
      expect(link.getAttribute("href")).toBe(`${window.location.origin}/r/${ws.ids[0]}`);
      expect(screen.getAllByRole("img", { name: /QR code/ })).toHaveLength(1);
      expect(screen.getAllByText(NOTE)).toHaveLength(1);
    });

    it(`${ws.name}, the plan could not be read: the link still shows`, async () => {
      await show(ws.name, [row(1, ws.ids[0])], () => Promise.reject(new TypeError("network")));
      expect(await screen.findByRole("link", { name: "Verify online" })).toBeTruthy();
      expect(screen.getAllByText(NOTE)).toHaveLength(1);
    });

    it(`${ws.name}, a paid plan on the app's real origin: only the href and the QR name it`, async () => {
      const origin = "https://app.levyrail.com";
      await show(
        ws.name,
        [row(1, ws.ids[0]), row(2, ws.ids[1])],
        () => Promise.resolve(usage("plan_2")),
        origin,
      );
      const links = await screen.findAllByRole("link", { name: "Verify online" });
      expect(links.map((a) => a.getAttribute("href"))).toEqual(
        ws.ids.map((id) => `${origin}/r/${id}`),
      );
      const codes = screen.getAllByRole("img", { name: "QR code of this receipt's public page" });
      expect(codes.map(decode)).toEqual(ws.ids.map((id) => `${origin}/r/${id}`));
      // Visible text: never. Markup: only in an href or the QR's own data-url.
      expect(document.body.textContent).not.toMatch(/levyrail/i);
      const rest = document.body.innerHTML
        .replace(/ href="https:\/\/app\.levyrail\.com\/r\/[A-Za-z0-9_-]{22}"/g, "")
        .replace(/ data-url="https:\/\/app\.levyrail\.com\/r\/[A-Za-z0-9_-]{22}"/g, "");
      expect(rest).not.toMatch(/levyrail/i);
      expect(document.title).not.toMatch(/levyrail/i);
    });
  }

  it("free plan, no row has a valid public id: no column and no line", async () => {
    await show("Agency A", [row(1, null), row(2, "short"), row(3, "AAAAAAAAAAAAAAAAAAAA/A")], free);
    await settle();
    await settle();
    expect(screen.queryByRole("columnheader", { name: "Verify online" })).toBeNull();
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it("without a plan reader: the link still shows", async () => {
    await show("Agency A", [row(1, "AAAAAAAAAAAAAAAAAAAAAA")]);
    expect(await screen.findByRole("link", { name: "Verify online" })).toBeTruthy();
  });
});

describe("layout: the column fits the page on screen", () => {
  it("rows with links sit in a frame where the time, the agent and the header may wrap, on screen only", async () => {
    await show("Agency A", [row(1, "AAAAAAAAAAAAAAAAAAAAAA")]);
    const link = await screen.findByRole("link", { name: "Verify online" });
    expect(link.closest(".client-actions--verify")).not.toBeNull();
    const css = readFileSync(
      join(import.meta.dirname, "..", "src", "client-report.css"),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    const block = css.slice(
      css.indexOf("@media screen and (min-width: 641px) {\n  .client-actions--verify"),
    );
    expect(block).toMatch(
      /^@media screen and \(min-width: 641px\) \{\s*\.client-actions--verify \.lr-table\.lr-table thead th:last-child \{\s*white-space: normal;\s*\}\s*\.client-actions--verify td:first-child \.nowrap,\s*\.client-actions--verify td:nth-child\(4\) \.nowrap \{\s*white-space: normal;\s*\}\s*\.client-actions--verify td:first-child \.nowrap \{\s*display: inline-block;\s*min-width: 10\.5ch;\s*\}\s*\.client-actions--verify \.client-qr \{\s*width: 56px;\s*height: 56px;\s*\}\s*\}/,
    );
  });

  it("without links, the table keeps its usual padding", async () => {
    await show("Agency A", [row(1, null)]);
    await screen.findByText("type.1");
    expect(document.querySelector(".client-actions--verify")).toBeNull();
  });
});

describe("C12's nits on #1855", () => {
  it("each link keeps its name and is described by its row's action and time", async () => {
    await show("Agency A", [row(1, "AAAAAAAAAAAAAAAAAAAAAA"), row(2, "BBBBBBBBBBBBBBBBBBBBBB")]);
    const links = await screen.findAllByRole("link", { name: "Verify online" });
    expect(links.map((a) => a.getAttribute("aria-describedby"))).toEqual([
      "verify-00000000-0000-4000-8000-000000000001",
      "verify-00000000-0000-4000-8000-000000000002",
    ]);
    const described = links.map(
      (a) => document.getElementById(a.getAttribute("aria-describedby") ?? "")?.textContent,
    );
    expect(described).toEqual(["type.1, 2026-12-03 10:00 UTC", "type.2, 2026-12-03 10:00 UTC"]);
    expect(described.join(" ")).not.toMatch(/levyrail/i);
  });

  const css = () =>
    readFileSync(join(import.meta.dirname, "..", "src", "client-report.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );

  it("on screen the link stays on one line, in the room of a narrower padding", () => {
    expect(css()).toMatch(
      /@media screen and \(min-width: 641px\) \{\s*\.client-actions--verify \.client-verify a \{\s*white-space: nowrap;\s*font-size: var\(--lr-text-xs\);\s*\}\s*\.client-actions--verify \.lr-table\.lr-table th:last-child,\s*\.client-actions--verify \.lr-table\.lr-table td:last-child \{\s*padding-inline: var\(--lr-space-1\);\s*\}\s*\}/,
    );
  });

  it("in print the cost column gets 18ch, the header, the time and the agent wrap", () => {
    expect(css()).toMatch(
      /@media print \{\s*\.client-actions--verify \.lr-table\.lr-table thead th:last-child \{\s*white-space: normal;\s*\}\s*\.client-actions--verify td:first-child \.nowrap,\s*\.client-actions--verify td:nth-child\(4\) \.nowrap \{\s*white-space: normal;\s*\}\s*\.client-actions--verify td:first-child \.nowrap \{\s*display: inline-block;\s*min-width: 10\.5ch;\s*\}\s*\.client-actions--verify \.lr-table\.lr-table td\[data-align="end"\] \{\s*min-width: 18ch;\s*\}\s*\}/,
    );
  });
});
