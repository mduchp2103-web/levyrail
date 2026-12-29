import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { Root } from "../src/Root.js";

/**
 * C5 walk 15 on the public receipt page, in C9's words (8037728945): a stranger reads what a
 * receipt is (W15-5) and where to check its signature (W15-6). Two receipts of two workspaces.
 */
afterEach(cleanup);

const receipt = (id: string, host: string) => ({
  schema: "levyrail.public_receipt.v1",
  action_id: id,
  type: "cms.publish_post",
  snapshot: { hash: "a".repeat(64) },
  target: { host },
  verification: {
    checks: [{ check: "public_url", result: "pass", checked_at: "2026-12-01T00:00:01Z" }],
  },
  signatures: [{ kid: "k", jws: "a.b.c" }],
  unsigned_reason: null,
});
const RECEIPTS = [
  { pub: "pub_a", body: receipt("00000000-0000-4000-8000-000000000a01", "blog-a.example") },
  { pub: "pub_b", body: receipt("00000000-0000-4000-8000-000000000b01", "blog-b.example") },
];

describe.each(RECEIPTS)("public receipt $pub", ({ pub, body }) => {
  it("says what a receipt is and how anyone can check its signature", async () => {
    window.history.replaceState(null, "", `/r/${pub}`);
    const client = createApiClient(
      (url) =>
        (url instanceof Request ? url.url : url.toString()) === `/public/receipts/${pub}`
          ? Promise.resolve(
              new Response(JSON.stringify(body), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              }),
            )
          : Promise.reject(new TypeError("network")),
      () => "",
    );
    render(<Root client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
    await screen.findByRole("heading", { name: "Levyrail receipt" });
    expect(screen.getByText(body.target.host)).toBeTruthy();
    const lead = document.querySelector(".public-receipt-lead");
    expect(lead?.textContent).toBe(
      "A record of one action an AI agent took: who allowed it, what happened, and how it was checked.",
    );
    const how = document.querySelector(".public-receipt-how") as HTMLElement;
    expect(how.textContent).toBe(
      "Anyone can check this receipt's signature with Levyrail's public keys. How to check it",
    );
    // On this deployment's own origin, which serves the API's keys file, as the signature check
    // reads them: staging, a preview or a local stack each link to their own keys (C7 S1).
    expect(within(how).getByRole("link", { name: "public keys" }).getAttribute("href")).toBe(
      "/.well-known/levyrail-receipt-keys.json",
    );
    expect(within(how).getByRole("link", { name: "How to check it" }).getAttribute("href")).toBe(
      "https://levyrail.com/receipt-standard",
    );
  });
});
