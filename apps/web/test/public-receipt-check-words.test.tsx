import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { PublicReceiptPage } from "../src/PublicReceipt.js";

/**
 * Each known check reads in words on the public receipt (C3's wording 8010028802); a code the page
 * does not know shows as itself, so a new check is never hidden or misdescribed.
 */
afterEach(cleanup);

const AT = "2026-12-01T00:00:01Z";
function open(checks: readonly string[]) {
  const body = {
    schema: "levyrail.public_receipt.v1",
    action_id: "00000000-0000-4000-8000-000000000a01",
    type: "cms.publish_post",
    snapshot: { hash: "a".repeat(64) },
    target: { host: "blog.example" },
    verification: { checks: checks.map((check) => ({ check, result: "pass", checked_at: AT })) },
  };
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

describe("public receipt: each check in words", () => {
  it.each([
    ["public_url", "Read the page at its public address and matched it to this post"],
    ["rest_readback", "Read the post back through the site's API: its status and its content"],
    [
      "http_check",
      "Called the address set before approval and compared the answer with what was declared",
    ],
  ])("%s reads as what it checked, then its time", async (check, words) => {
    open([check]);
    const line = await screen.findByText(`${words}, 1 Dec 2026, 00:00 UTC`);
    expect(line.getAttribute("datetime")).toBe(AT);
    expect(document.body.textContent).not.toContain(check);
  });

  it.each(["new_check", "toString", "__proto__"])(
    "an unknown code (%s) shows as itself",
    async (check) => {
      open([check]);
      expect(await screen.findByText(`${check} at 1 Dec 2026, 00:00 UTC`)).toBeTruthy();
    },
  );
});
