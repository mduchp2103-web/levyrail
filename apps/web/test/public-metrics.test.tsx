import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { PublicMetricsPage } from "../src/PublicMetrics.js";

afterEach(cleanup);

/** ADR-022 §2.6, verbatim. */
const WORDING =
  "counted from Levyrail's database; sandbox and test-network actions and accounts Levyrail marked internal are excluded. The numbers include every other account that meets the minimum in §2.4, including test accounts of people we know; this is not a count of customers; a small number of accounts can still make up most of a number.";

const ABOVE = {
  as_of: "2027-03-01T00:00:00Z",
  outcomes_all_time: { verified: 1840, failed: 112, unknown: 9, not_checked: 431 },
  outcomes_30d: { verified: 402, failed: 21, unknown: 2, not_checked: 77 },
  organizations_with_verified_action: 14,
  chain_verified_payments: null,
  signed_receipts: 2210,
};
const BELOW = {
  as_of: "2027-03-01T00:00:00Z",
  outcomes_all_time: null,
  outcomes_30d: null,
  organizations_with_verified_action: null,
  chain_verified_payments: null,
  signed_receipts: null,
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

/** A signed-out browser: no cookie; every request is recorded; no answer = network failure. */
function open(answer?: () => Response | Promise<Response>) {
  const calls: { url: string; method: string; init?: RequestInit }[] = [];
  const client = createApiClient(
    (url, init) => {
      calls.push({
        url: url instanceof Request ? url.url : url.toString(),
        method: init?.method ?? "GET",
        ...(init === undefined ? {} : { init }),
      });
      return answer ? Promise.resolve(answer()) : Promise.reject(new TypeError("network"));
    },
    () => "",
  );
  render(<PublicMetricsPage client={client} />);
  return calls;
}

const ready = () => screen.findByRole("table");
const page = () => within(screen.getByRole("main"));

describe("public numbers page (ADR-022 §2; api-spec §6.6c)", () => {
  it("asks GET /public/metrics once, with no body, and shows one main and one h1", async () => {
    const calls = open(() => json(200, ABOVE));
    await ready();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET /public/metrics"]);
    expect(calls[0]?.init?.body).toBeUndefined();
    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("shows a loading state inside the page while the answer is on its way", () => {
    open(() => new Promise<Response>(() => {}));
    expect(page().getByRole("status").textContent).toBe("Loading…");
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("shows the four outcomes for both periods as plain counts in one table", async () => {
    open(() => json(200, ABOVE));
    const table = await ready();
    const t = within(table);
    expect(t.getAllByRole("columnheader").map((h) => h.textContent)).toEqual([
      "Outcome",
      "All time",
      "Last 30 days",
    ]);
    const rows = t.getAllByRole("row").slice(1);
    expect(rows.map((r) => [...r.children].map((c) => c.textContent))).toEqual([
      ["Verified", "1,840", "402"],
      ["Failed", "112", "21"],
      ["Unknown", "9", "2"],
      ["Not checked", "431", "77"],
    ]);
    for (const h of t.getAllByRole("rowheader")) expect(h.getAttribute("scope")).toBe("row");
    for (const h of t.getAllByRole("columnheader")) expect(h.getAttribute("scope")).toBe("col");
  });

  it("gives unknown and failed the same element as verified: no emphasis, no smaller text", async () => {
    open(() => json(200, ABOVE));
    const table = await ready();
    const cells = [...table.querySelectorAll("tbody td")];
    expect(cells).toHaveLength(8);
    for (const c of cells) {
      expect(c.children).toHaveLength(0); // a plain count, no <strong>, <small> or <span>
      expect(c.getAttribute("class")).toBeNull();
      expect(c.getAttribute("style")).toBeNull();
    }
  });

  it("shows no rate, no percentage and no total", async () => {
    open(() => json(200, ABOVE));
    await ready();
    const text = screen.getByRole("main").textContent;
    expect(text).not.toMatch(/%|\b(percent|percentage|rates?|totals?)\b/i);
    // 1840 + 112 + 9 + 431
    expect(text).not.toContain("2,392");
    expect(text).not.toContain("2392");
  });

  it("shows the other three numbers, null as 'Not measured yet', never 0", async () => {
    open(() => json(200, ABOVE));
    await ready();
    const value = (term: string) =>
      screen.getByText(term, { selector: "dt" }).nextElementSibling?.firstChild?.textContent;
    expect(value("Organisations with a verified action")).toBe("14");
    expect(value("Payment checks that passed on a mainnet")).toBe("Not measured yet");
    expect(value("Signed receipt versions")).toBe("2,210");
    expect(screen.getByRole("main").textContent).not.toMatch(/\b0\b/);
  });

  it("never calls a signed receipt verified", async () => {
    open(() => json(200, ABOVE));
    await ready();
    const dd = screen.getByText("Signed receipt versions", { selector: "dt" }).nextElementSibling;
    expect(dd?.textContent).toMatch(/not a verification/i);
    expect(dd?.textContent.replace(/not a verification/i, "")).not.toMatch(/verif/i);
  });

  it("gives every number one line of definition and the date as a UTC day", async () => {
    open(() => json(200, ABOVE));
    await ready();
    for (const dd of document.querySelectorAll("dd")) expect(dd.querySelector("p")).not.toBeNull();
    expect(screen.getAllByText(/Verified:|Failed:|Unknown:|Not checked:/)).toHaveLength(4);
    const time = document.querySelector("time");
    expect(time?.getAttribute("datetime")).toBe("2027-03-01T00:00:00Z");
    expect(time?.textContent).toBe("1 March 2027 (UTC)");
  });

  it("includes the §2.6 sentence verbatim and makes no compliance claim", async () => {
    open(() => json(200, ABOVE));
    await ready();
    const text = screen.getByRole("main").textContent;
    expect(text).toContain(WORDING);
    expect(text).not.toMatch(/compliant|certified|guaranteed/i);
  });

  it("below the threshold shows one clear 'Not measured yet' state and no number", async () => {
    open(() => json(200, BELOW));
    await screen.findByText(/^Not measured yet/);
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    const text = screen.getByRole("main").textContent;
    expect(text).not.toMatch(/\b0\b/);
    expect(text).toContain(WORDING);
    expect(document.querySelector("time")?.textContent).toBe("1 March 2027 (UTC)");
  });

  it.each([
    [
      "a 503 with Retry-After",
      () => json(503, { code: "service_unavailable" }, { "Retry-After": "300" }),
    ],
    ["a 503 without Retry-After", () => json(503, { code: "service_unavailable" })],
    ["a 429", () => json(429, { code: "rate_limited" })],
    ["a 500", () => json(500, { code: "internal" })],
    ["a page that is not JSON", () => new Response("<html>", { status: 200 })],
    ["no answer at all", undefined],
  ])("%s says the numbers are not available right now", async (_, answer) => {
    open(answer);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/^The numbers are not available right now\./);
    expect(page().getByRole("alert")).toBe(alert);
    expect(screen.queryByRole("table")).toBeNull();
  });

  const missingKey: Partial<typeof ABOVE> = { ...ABOVE };
  delete missingKey.signed_receipts;
  it.each([
    ["an extra key", { ...ABOVE, rate: 0.9 }],
    ["a missing key", missingKey],
    ["an extra outcome key", { ...ABOVE, outcomes_30d: { ...ABOVE.outcomes_30d, total: 1 } }],
    ["a negative count", { ...ABOVE, signed_receipts: -1 }],
    [
      "a negative outcome",
      { ...ABOVE, outcomes_all_time: { ...ABOVE.outcomes_all_time, unknown: -1 } },
    ],
    ["a fraction", { ...ABOVE, organizations_with_verified_action: 1.5 }],
    ["a count as a string", { ...ABOVE, signed_receipts: "2210" }],
    ["a count above below-threshold nulls", { ...BELOW, signed_receipts: 3 }],
    ["outcomes without the 30 days", { ...ABOVE, outcomes_30d: null }],
    ["outcomes without the organisations", { ...ABOVE, organizations_with_verified_action: null }],
    ["an as_of that is not a day start", { ...ABOVE, as_of: "2027-03-01T05:00:00Z" }],
    ["an as_of that does not exist", { ...ABOVE, as_of: "2027-02-31T00:00:00Z" }],
    ["an as_of without time", { ...ABOVE, as_of: "2027-03-01" }],
    ["an array", [ABOVE]],
    ["null", null],
  ])("an answer with %s is a failure, never guessed", async (_, body) => {
    open(() => json(200, body));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/^The numbers are not available right now\./);
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("a failed read offers to read again, which asks once more", async () => {
    let n = 0;
    const calls = open(() =>
      ++n === 1 ? json(503, { code: "service_unavailable" }) : json(200, ABOVE),
    );
    await screen.findByRole("alert");
    screen.getByRole("button", { name: "Try again" }).click();
    await ready();
    expect(calls).toHaveLength(2);
  });
});
