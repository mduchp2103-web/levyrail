// Attack file for the "Read at the source" time of the public receipt (#2247, C7's NaN nit): a
// time is written for people only when it is a real instant; anything else is shown as given. A
// calendar-invalid time (30 February) is not a real instant: Date.parse rolls it over, so a page
// that trusts Date.parse alone prints a different, confident date. Two workspaces.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { PublicReceiptPage } from "../src/PublicReceipt.js";

afterEach(cleanup);

const HOSTS = ["a.notion.site", "b.myshopify.com"] as const;
async function show(host: string, checkedAt: unknown) {
  const body = {
    schema: "levyrail.public_receipt.v1",
    action_id: "00000000-0000-4000-8000-000000000a01",
    type: "notion.update_page",
    snapshot: { hash: "a".repeat(64) },
    target: { host },
    verification: {
      checks: [{ check: "connector_read", result: "pass", checked_at: checkedAt }],
    },
  };
  const client = createApiClient(
    (url) =>
      (url instanceof Request ? url.url : url.toString()) === "/public/receipts/pub_x"
        ? Promise.resolve(
            new Response(JSON.stringify(body), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          )
        : Promise.reject(new TypeError("network")),
    () => "",
  );
  render(<PublicReceiptPage client={client} publicId="pub_x" />);
  await screen.findByText(host);
  const line = /Read at the source, [^]*/.exec(document.body.textContent)?.[0] ?? "";
  cleanup();
  return line;
}

describe.each(HOSTS)("host %s", (host) => {
  it("a real instant is written for people", async () => {
    expect(await show(host, "2026-12-23T10:02:05.000Z")).toContain("23 Dec 2026, 10:02 UTC");
    expect(await show(host, "2026-02-28T23:59:59Z")).toContain("28 Feb 2026, 23:59 UTC");
    expect(await show(host, "2028-02-29T00:00:00Z")).toContain("29 Feb 2028, 00:00 UTC");
  });

  it.each([
    "garbage",
    "",
    "2026-12-23",
    "2026-12-23T10:02:05",
    "2026-12-23T10:02:05+02:00",
    "2026-12-23T10:02:05+00:00",
    "2026-12-23 10:02:05Z",
    "Tue, 23 Dec 2026 10:02:05 GMT",
    "2026-12-23t10:02:05z",
    "2026-13-01T00:00:00Z",
    "2026-12-23T23:59:60Z",
    "2026-12-23T10:02:05.1234567890Z",
    "  2026-12-23T10:02:05Z",
    "2026-12-23T10:02:05Z\n",
    "２０２６-12-23T10:02:05Z",
  ])("%j is shown as given, never as NaN, Invalid Date or another time", async (t) => {
    const line = await show(host, t);
    expect(line).not.toMatch(/NaN|Invalid/);
    expect(line).not.toMatch(/\bUTC\b/);
  });

  it.each([
    "2026-02-30T10:00:00Z",
    "2026-02-29T10:00:00Z",
    "2026-04-31T10:00:00Z",
    "2026-12-23T24:00:00Z",
  ])("%j is not a real instant: never rolled over into another date", async (t) => {
    const line = await show(host, t);
    expect(line, "a confident date for a time that does not exist").not.toMatch(/\bUTC\b/);
    expect(line).toContain(t);
  });
});
