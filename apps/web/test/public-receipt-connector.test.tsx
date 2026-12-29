import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { Root } from "../src/Root.js";

/**
 * A public receipt resting on a connector read (ADR-037 §2–§4): the closed field list of §3, the
 * fixed sentence of §2, and `host_private` (§4) for a shop's own host. Two orgs' receipts, each
 * page shows only its own; the canaries of §6 test 6 never reach the page.
 */
afterEach(cleanup);

const CANARIES = [
  "obj-canary-7f3a",
  "Canary Account Label",
  "Canary Property",
  "canary value",
  "Canary Person",
  "canary@person.example",
  "123456789",
  "EUR",
];
const receipt = (org: "a" | "b", over: Record<string, unknown> = {}) => ({
  schema: "levyrail.public_receipt.v1",
  action_id:
    org === "a" ? "01940000-0000-7000-8000-00000000a0a1" : "01940000-0000-7000-8000-00000000b0b1",
  type: "notion.update_page",
  provider: "notion",
  target: { host: "api.notion.com" },
  execution: { closed_at: "2026-12-23T10:00:00.000Z" },
  snapshot: { hash: (org === "a" ? "a" : "b").repeat(64) },
  verification: {
    status: "VERIFIED",
    evidence_level: "verified",
    checks: [{ check: "connector_read", result: "pass", checked_at: "2026-12-23T10:02:05.000Z" }],
  },
  // What a faulty API might add: none of it is on the allowlist, so none of it is shown.
  object_id: CANARIES[0],
  account: { label: CANARIES[1] },
  properties: { [CANARIES[2] ?? "p"]: CANARIES[3] },
  people: [{ name: CANARIES[4], email: CANARIES[5] }],
  amount: { micros: CANARIES[6], currency: CANARIES[7] },
  ...over,
});
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function open(id: string, body: unknown) {
  window.history.replaceState(null, "", `/r/${id}`);
  const client = createApiClient(
    (url) => {
      const key = url instanceof Request ? url.url : url.toString();
      return key === `/public/receipts/${id}`
        ? Promise.resolve(json(200, body))
        : Promise.reject(new TypeError("network"));
    },
    () => "",
  );
  render(<Root client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
}

const LIMIT =
  "Checked by Levyrail at the source with the owner's read-only access. You cannot repeat this check yourself";

describe("a public receipt resting on a connector read (ADR-037)", () => {
  it.each(["a", "b"] as const)(
    "org %s: the closed field list, the check in words, and nothing of another org",
    async (org) => {
      open(`pub_${org}`, receipt(org));
      await screen.findByRole("heading", { name: "Levyrail receipt" });
      const page = document.body.textContent;
      screen.getByText("notion.update_page");
      screen.getByText("notion");
      screen.getByText("api.notion.com");
      const finished = screen.getByText("23 Dec 2026, 10:00 UTC");
      expect(finished.tagName).toBe("TIME");
      expect(finished.getAttribute("datetime")).toBe("2026-12-23T10:00:00.000Z");
      const read = screen.getByText("Read at the source,", { exact: false });
      expect(read.textContent).toBe("Read at the source, 23 Dec 2026, 10:02 UTC");
      expect(read.querySelector("time")?.getAttribute("datetime")).toBe("2026-12-23T10:02:05.000Z");
      expect(page).toContain((org === "a" ? "a" : "b").repeat(64));
      expect(page).not.toContain((org === "a" ? "b" : "a").repeat(64));
      for (const c of CANARIES) expect(page).not.toContain(c);
    },
  );

  it("signed, not checked here: no claim that Levyrail made it", async () => {
    open(
      "pub_s",
      receipt("a", { signatures: [{ kid: "k", jws: "a.b.c" }], unsigned_reason: null }),
    );
    await screen.findByText(`${LIMIT}.`);
    expect(document.body.textContent).not.toContain("the signature shows Levyrail made it");
  });

  it("host_private: no signature, the reason in words, and the owner-held sentence", async () => {
    open(
      "pub_h",
      receipt("a", {
        type: "shopify.refund_order",
        provider: "shopify",
        target: undefined,
        signatures: [],
        unsigned_reason: "host_private",
      }),
    );
    await screen.findByText("The signature is not shown because it names the shop's address.");
    screen.getByText(`${LIMIT}. The signature is held privately by the owner.`);
    expect(document.body.textContent).not.toMatch(/Signed by Levyrail/);
  });

  it("not signed yet: the sentence claims no signature", async () => {
    open("pub_n", receipt("a"));
    await screen.findByText(`${LIMIT}.`);
    expect(document.body.textContent).not.toContain("the signature shows");
  });

  it("a provider that is not the type's prefix, or a malformed finish time, is not shown", async () => {
    open("pub_p", receipt("a", { provider: "stripe", execution: { closed_at: "yesterday" } }));
    await screen.findByRole("heading", { name: "Levyrail receipt" });
    expect(screen.queryByText("Provider")).toBeNull();
    expect(screen.queryByText("Finished")).toBeNull();
    expect(document.body.textContent).not.toContain("stripe");
  });

  it("a page with a public-address check keeps its words and gets no connector sentence", async () => {
    open(
      "pub_w",
      receipt("a", {
        verification: {
          checks: [
            { check: "connector_read", result: "pass", checked_at: "2026-12-23T10:02:05.000Z" },
            { check: "http_check", result: "pass", checked_at: "2026-12-23T10:00:06.000Z" },
          ],
        },
      }),
    );
    await screen.findByText(
      "Called the address set before approval and compared the answer with what was declared, 23 Dec 2026, 10:00 UTC",
    );
    expect(document.body.textContent).not.toContain(LIMIT);
  });
});
