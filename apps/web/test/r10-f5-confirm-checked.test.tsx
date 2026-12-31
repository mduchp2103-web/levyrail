// R10-F5 (C12, ops #2 8096192530; layout ops #5 8166792806, C15 8166702633): two /confirm links
// for two receipts of one type looked the same. The receipt card now has a "Checked" row: the
// latest signed `checked_at` of the view's checks, in the same form as the table's "Checked at".
// No contract change: the view already sends each check's time. Order of the card: Type, Result,
// Checked, Signature. Two agencies, two tokens.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { createConfirmLinkApi } from "../src/confirm-link.js";
import { ConfirmPage } from "../src/ConfirmPage.js";

afterEach(cleanup);

const AGENCIES = [
  {
    token: "AAAAAAAAAAAAAAAAAAAAAA",
    name: "North Agency",
    // The latest is not the last row: the row takes the latest time, not the table's end.
    checks: [
      { check: "public_url", result: "pass", checked_at: "2026-12-20T10:00:00.000Z" },
      { check: "title", result: "pass", checked_at: "2026-12-21T09:30:00.000Z" },
      { check: "body", result: "pass", checked_at: "2026-12-20T10:00:01.000Z" },
    ],
    shown: "21 Dec 2026, 09:30 UTC",
  },
  {
    token: "BBBBBBBBBBBBBBBBBBBBBw",
    name: "South Studio",
    checks: [{ check: "public_url", result: "pass", checked_at: "2026-11-02T23:59:00.000Z" }],
    shown: "2 Nov 2026, 23:59 UTC",
  },
] as const;

function open(a: (typeof AGENCIES)[number]) {
  const view = {
    type: "cms.publish_post",
    verdict: "VERIFIED",
    checks: a.checks,
    signature_status: "signed",
    agency_display_name: a.name,
    client_confirmed_version: null,
  };
  const api = createApiClient(
    (url) =>
      (url instanceof Request ? url.url : url.toString()) === "/public/confirmations/view"
        ? Promise.resolve(
            new Response(JSON.stringify(view), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          )
        : new Promise<Response>(() => undefined),
    () => "",
  );
  render(
    <ConfirmPage
      api={createConfirmLinkApi(api)}
      token={a.token}
      now={() => Date.parse("2026-12-25T10:00:00.000Z")}
    />,
  );
}

describe.each(AGENCIES)("the receipt card on $name's link", (a) => {
  it("names the latest check time in a Checked row, after Result", async () => {
    open(a);
    await screen.findByText(`${a.name} asks you to confirm this receipt.`);
    const card = screen.getByRole("region", { name: "Receipt" });
    const dl = card.querySelector("dl");
    if (dl === null) throw new Error("no dl");
    expect([...dl.querySelectorAll("dt")].map((d) => d.textContent)).toEqual([
      "Type",
      "Result",
      "Checked",
      "Signature",
    ]);
    const checked = [...dl.querySelectorAll("dt")].find((d) => d.textContent === "Checked");
    expect(checked?.nextElementSibling?.textContent).toBe(a.shown);
    // The table keeps every check's own time.
    const table = within(card).getByRole("table", { name: "Checks" });
    expect(within(table).getAllByRole("row")).toHaveLength(a.checks.length + 1);
  });
});

// C12's should-fix (ops #5 8167406718): at 320 the value wrapped as "21 Dec 2026, 09:30" / "UTC",
// so the zone stood alone. The day and the time with its zone are each kept whole: the line can
// break only after the comma. jsdom lays nothing out: the parts and the rule are checked here.
describe.each(AGENCIES)("the Checked value on $name's link", (a) => {
  it("keeps the day whole and the time with its zone", async () => {
    open(a);
    await screen.findByText(`${a.name} asks you to confirm this receipt.`);
    const dl = screen.getByRole("region", { name: "Receipt" }).querySelector("dl");
    const dd = [...(dl?.querySelectorAll("dt") ?? [])].find(
      (d) => d.textContent === "Checked",
    )?.nextElementSibling;
    const parts = [...(dd?.querySelectorAll(".confirm-nowrap") ?? [])].map((e) => e.textContent);
    const [day = "", time = ""] = a.shown.split(/(?<=,) /);
    expect(parts).toEqual([day, time]);
    expect(time).toMatch(/^\d{2}:\d{2} UTC$/);
    const css = readFileSync(join(import.meta.dirname, "..", "src", "confirm-page.css"), "utf8");
    expect(/\.confirm-nowrap \{([^}]*)\}/.exec(css)?.[1] ?? "").toMatch(/white-space:\s*nowrap/);
  });
});
