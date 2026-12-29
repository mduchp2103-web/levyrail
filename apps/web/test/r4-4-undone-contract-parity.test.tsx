import { PublicReceiptV1 } from "@levyrail/contracts/api";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { PublicReceiptPage } from "../src/PublicReceipt.js";

/**
 * R4-4 against the merged contract (#2870, coordinator 8182402823): for each `undone` value the
 * page shows the "Undone on" line exactly when the contract's own `PublicReceiptV1.undone` accepts
 * it, so the page never claims an undo the contract would refuse, nor hides one it serves. Two
 * orgs' receipts: org B's stays without the line whatever org A's carries.
 */
afterEach(cleanup);

const undoneSchema = PublicReceiptV1.shape.undone;
const ORG_A = "00000000-0000-4000-8000-0000000000a1";
const ORG_B = "00000000-0000-4000-8000-0000000000b1";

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

const VALUES: readonly (readonly [string, unknown])[] = [
  ["absent", undefined],
  ["null", null],
  ["an instant", { at: "2026-12-29T07:30:12Z" }],
  ["milliseconds", { at: "2026-12-24T23:00:00.000Z" }],
  ["microseconds", { at: "2026-12-24T23:00:00.123456Z" }],
  ["ten fraction digits", { at: "2026-12-29T10:00:00.1234567890Z" }],
  ["thirty fraction digits", { at: `2026-12-29T10:00:00.${"1".repeat(30)}Z` }],
  ["an offset", { at: "2026-12-24T23:00:00+01:00" }],
  ["a date only", { at: "2026-12-24" }],
  ["no seconds", { at: "2026-12-24T23:00Z" }],
  ["30 February", { at: "2026-02-30T07:30:12Z" }],
  ["31 April", { at: "2026-04-31T07:30:12Z" }],
  ["hour 24", { at: "2026-12-24T24:00:00Z" }],
  ["lower-case z", { at: "2026-12-24T23:00:00z" }],
  ["an empty object", {}],
  ["an extra key", { at: "2026-12-24T23:00:00Z", by: "someone" }],
  ["a number", { at: 1766617200000 }],
  ["a string", "2026-12-24T23:00:00Z"],
  ["true", true],
  ["an array with an own at", Object.assign([], { at: "2026-12-24T23:00:00Z" })],
];

describe("R4-4: the Undone line follows the contract", () => {
  it.each(VALUES)("%s", async (_w, undone) => {
    const accepted = undoneSchema.safeParse(undone).success;
    open(receipt(ORG_A, undone), "pub_a");
    await screen.findByRole("heading", { level: 1, name: "Levyrail receipt" });
    expect(screen.queryByText(/^Undone on /) !== null).toBe(accepted && undone != null);
    cleanup();
    open(receipt(ORG_B), "pub_b");
    await screen.findByRole("heading", { level: 1, name: "Levyrail receipt" });
    expect(screen.queryByText(/^Undone on /)).toBeNull();
  });
});
