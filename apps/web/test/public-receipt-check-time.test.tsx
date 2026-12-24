import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { PublicReceiptPage } from "../src/PublicReceipt.js";

/**
 * Each check line of the public receipt reads its time for people, in the badge's form, with the
 * exact instant in `dateTime` (first-run walk 8006104981). A time that is not a strict UTC instant
 * shows as the API gave it, never as "Invalid Date".
 */
afterEach(cleanup);

const receipt = (checked_at: string) => ({
  schema: "levyrail.public_receipt.v1",
  action_id: "00000000-0000-4000-8000-000000000a01",
  type: "cms.publish_post",
  snapshot: { hash: "a".repeat(64) },
  target: { host: "blog.example" },
  verification: {
    checks: [
      { check: "public_url", result: "pass", checked_at },
      { check: "rest_readback", result: "pass", checked_at: "2026-12-03T10:02:05Z" },
    ],
  },
});
function open(body: unknown) {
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
  render(<PublicReceiptPage client={client} publicId="pub_1" />);
}

describe("public receipt: each check's time for people", () => {
  it("reads '<check> at 1 Dec 2026, 00:00 UTC' and keeps the exact instant in dateTime", async () => {
    open(receipt("2026-12-01T00:00:01Z"));
    const line = await screen.findByText(
      "Read the page at its public address and matched it to this post, 1 Dec 2026, 00:00 UTC",
    );
    expect(line.tagName).toBe("TIME");
    expect(line.getAttribute("datetime")).toBe("2026-12-01T00:00:01Z");
    expect(
      screen.getByText(
        "Read the post back through the site's API: its status and its content, 3 Dec 2026, 10:02 UTC",
      ),
    ).toBeTruthy();
  });

  it("a time that is not a strict UTC instant shows as given", async () => {
    open(receipt("2026-12-01 00:00:01"));
    expect(
      await screen.findByText(
        "Read the page at its public address and matched it to this post, 2026-12-01 00:00:01",
      ),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain("Invalid");
  });
});
