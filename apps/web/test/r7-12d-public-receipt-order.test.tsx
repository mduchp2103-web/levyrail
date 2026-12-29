import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { PublicReceiptPage } from "../src/PublicReceipt.js";

/**
 * Round 7, R7-12d (C12, ops #2 8135942890): a person who scanned the QR met "Download evidence
 * pack" and a badge code before the page said what it is. Now: the title, the sentence, the
 * verdict, the facts and the checks; then one block "Check it yourself" with the pack and, folded
 * under "Show this badge on your site", the badge code for the site's owner. Two sites' receipts.
 */
afterEach(cleanup);

const RECEIPT = (host: string, signed = false) => ({
  schema: "levyrail.public_receipt.v1",
  action_id: "00000000-0000-4000-8000-000000000a01",
  type: "cms.publish_post",
  snapshot: { hash: "a".repeat(64) },
  target: { host },
  verification: {
    checks: [{ check: "public_url", result: "pass", checked_at: "2026-12-01T10:00:00Z" }],
  },
  ...(signed
    ? {
        signatures: [
          { receipt_version: 1, kid: "k1", jws: "h.p.s", signed_at: "2026-12-01T10:01:00Z" },
        ],
      }
    : {}),
});

function show(publicId: string, host: string, signed = false) {
  const client = createApiClient(
    () =>
      Promise.resolve(
        new Response(JSON.stringify(RECEIPT(host, signed)), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    () => "",
  );
  render(<PublicReceiptPage client={client} publicId={publicId} />);
}

const before = (a: Element, b: Element) =>
  (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

describe("R7-12d: the public receipt says what it is before what to download", () => {
  it.each([
    ["pub_a", "a.example"],
    ["pub_b", "b.example"],
  ])("%s: title, sentence, verdict, facts, checks; then 'Check it yourself'", async (id, host) => {
    show(id, host);
    const verdict = await screen.findByRole("region", { name: "Verified by Levyrail" });
    const h1 = screen.getByRole("heading", { level: 1 });
    const lead = screen.getByText(/A record of one action an AI agent took/);
    const facts = screen.getByText("Snapshot hash", { selector: "dt" });
    const checks = screen.getByRole("heading", { name: "Checks that passed" });
    const yourself = screen.getByRole("region", { name: "Check it yourself" });
    for (const [a, b] of [
      [h1, lead],
      [lead, verdict],
      [verdict, facts],
      [facts, checks],
      [checks, yourself],
    ] as const)
      expect(before(a, b)).toBe(true);

    // The verdict box holds the verdict only; the pack and the code are in the last block.
    expect(within(verdict).queryByRole("textbox")).toBeNull();
    const pack = within(yourself).getByRole("button", { name: /Download evidence pack/ });
    const fold = yourself.querySelector("details");
    expect(fold?.querySelector("summary")?.textContent).toBe("Show this badge on your site");
    expect(fold?.open).toBe(false);
    const code = within(yourself).getByRole<HTMLTextAreaElement>("textbox", { name: "Badge code" });
    expect(fold?.contains(code)).toBe(true);
    expect(before(pack, fold as Element)).toBe(true);
    expect(code.value).toContain(`/r/${id}"`);
    expect(before(lead, pack)).toBe(true);
  });

  // C7 S1 on #2706: a signed receipt's signature line is in "Check it yourself", after the checks
  // and under the pack, and not under the verdict box.
  it.each([
    ["pub_a", "a.example"],
    ["pub_b", "b.example"],
  ])("%s, signed: the signature line is in 'Check it yourself'", async (id, host) => {
    show(id, host, true);
    const yourself = await screen.findByRole("region", { name: "Check it yourself" });
    const verdict = screen.getByRole("region", { name: "Verified by Levyrail" });
    const checks = screen.getByRole("heading", { name: "Checks that passed" });
    const how = within(yourself).getByText(/^Anyone can check this receipt.s signature/);
    expect(how.closest("section")).toBe(yourself);
    expect(within(verdict).queryByText(/Anyone can check/)).toBeNull();
    expect(before(checks, how)).toBe(true);
    const pack = within(yourself).getByRole("button", { name: /Download evidence pack/ });
    expect(before(pack, how)).toBe(true);
    expect(screen.getAllByText(/Anyone can check/)).toHaveLength(1);
  });
});
