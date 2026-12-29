import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { PublicReceiptPage } from "../src/PublicReceipt.js";

/**
 * R4-4 / F14-19, ADR-020 A6 item 4 (decided 29/12, ops #6 8178195422 item 5): when Levyrail
 * verified an undo of the action, the public receipt says so above its verified line, with the
 * date, and keeps everything else; the verified line stays, since it is still true of what was done.
 * `undone` is unsigned and optional: `null`, absent, or anything not `{ at: <strict UTC instant> }`
 * shows nothing (rule 6: no line from a value the page cannot trust). Two orgs' receipts: org B's,
 * with no undo, is unchanged when org A's carries one.
 */
afterEach(cleanup);

const LINE =
  "Undone on 29 Dec 2026; Levyrail verified the undo. This receipt shows what was done and checked before it.";

const receipt = (actionId: string, undone?: unknown) => ({
  schema: "levyrail.public_receipt.v1",
  action_id: actionId,
  type: "cms.publish_post",
  snapshot: { hash: "a".repeat(64) },
  target: { host: "blog.example" },
  verification: {
    checks: [{ check: "public_url", result: "pass", checked_at: "2026-12-28T10:00:00Z" }],
  },
  ...(undone === undefined ? {} : { undone }),
});
const ORG_A_ACTION = "00000000-0000-4000-8000-0000000000a1";
const ORG_B_ACTION = "00000000-0000-4000-8000-0000000000b1";

function open(body: unknown, publicId: string) {
  const client = createApiClient(
    () =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    () => "",
  );
  render(<PublicReceiptPage client={client} publicId={publicId} />);
}

describe("R4-4: the public receipt of an undone action", () => {
  it("org A, undone: the line with its date comes before the verified line, which stays", async () => {
    open(receipt(ORG_A_ACTION, { at: "2026-12-29T07:30:12Z" }), "pub_a");
    await screen.findByRole("heading", { level: 1, name: "Levyrail receipt" });
    const line = screen.getByText((_, el) => el?.tagName === "P" && el.textContent === LINE);
    const time = line.querySelector("time");
    // The date only, also in the markup (ADR-020 §13 item 2).
    expect(time?.getAttribute("datetime")).toBe("2026-12-29");
    const verified = screen.getByText("Verified by Levyrail");
    expect(line.compareDocumentPosition(verified) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(ORG_A_ACTION)).toBeTruthy();
  });

  // ADR-020 §13 item 2 (C14 8179483145, C9 8179644952): the date only, in UTC, never the time; an
  // instant with fractions (the contract's OutRfc3339, as #2870 shows) is read as well.
  it.each([
    ["with fractions", "2026-12-29T07:30:12.000Z", "29 Dec 2026"],
    ["late in the UTC day", "2026-12-29T23:59:59Z", "29 Dec 2026"],
    ["early in the UTC day", "2026-12-30T00:00:01Z", "30 Dec 2026"],
  ])("org A, %s: the UTC date and no time", async (_w, at, date) => {
    open(receipt(ORG_A_ACTION, { at }), "pub_a");
    await screen.findByRole("heading", { level: 1, name: "Levyrail receipt" });
    const line = screen.getByText(
      (_, el) => el?.tagName === "P" && el.textContent.startsWith("Undone on "),
    );
    expect(line.textContent).toBe(LINE.replace("29 Dec 2026", date));
    expect(line.textContent).not.toMatch(/UTC|\d{2}:\d{2}/);
    expect(line.querySelector("time")?.getAttribute("datetime")).toBe(at.slice(0, 10));
  });

  it("org B, not undone (absent or null): no line, the page as before", async () => {
    open(receipt(ORG_B_ACTION), "pub_b");
    await screen.findByText("Verified by Levyrail");
    expect(screen.queryByText(/Undone on/)).toBeNull();
    cleanup();
    open(receipt(ORG_B_ACTION, null), "pub_b");
    await screen.findByText("Verified by Levyrail");
    expect(screen.queryByText(/Undone on/)).toBeNull();
  });

  it.each([
    ["a string", "2026-12-29T07:30:12Z"],
    ["no at", {}],
    ["at not a string", { at: 1767000000 }],
    ["at not an instant", { at: "29 Dec 2026" }],
    ["a date the calendar lacks", { at: "2026-02-30T07:30:12Z" }],
    ["an offset, not UTC", { at: "2026-12-29T08:30:12+01:00" }],
  ])("an undone value that is %s shows nothing and the receipt still shows", async (_, undone) => {
    open(receipt(ORG_A_ACTION, undone), "pub_a");
    await screen.findByText("Verified by Levyrail");
    expect(screen.queryByText(/Undone on/)).toBeNull();
    expect(screen.getByText(ORG_A_ACTION)).toBeTruthy();
  });
});
