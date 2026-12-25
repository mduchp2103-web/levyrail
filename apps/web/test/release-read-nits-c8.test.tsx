// C7's release read of apps/web (levyrail-ops #4 8052412117), the nits in C8's pages:
// - `/v`: "Check again" keeps the focus on the page while it reads; the signature's status region
//   stays mounted from "not signed yet" to "signed", so the change is announced.
// - `/r`: a "Read at the source" time that is not a real instant is shown as given, never "NaN".
// Two workspaces each.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { PublicReceiptPage } from "../src/PublicReceipt.js";
import { VerificationPage } from "../src/VerificationPage.js";
import { readVerification, type VerificationApi } from "../src/verification.js";

afterEach(cleanup);

const WORKSPACES = [
  { id: "01940000-0000-7000-8000-0000000000a1", kid: "lr-2026-12-a", host: "a.notion.site" },
  { id: "01940000-0000-7000-8000-0000000000b1", kid: "lr-2026-12-b", host: "b.myshopify.com" },
] as const;
const answer = (id: string, signature: unknown) => ({
  verification_id: id,
  state: "done",
  type: "notion.update_page",
  provider: "notion",
  account: null,
  object_id: "1f2e3d4c5b6a",
  since: "2026-12-23T09:00:00.000Z",
  since_by: "caller",
  tier: "lite",
  verdict: "VERIFIED",
  code: null,
  failed: null,
  counts: {},
  matched_by: "reported",
  duplicate_of: null,
  rechecks_of: null,
  external: null,
  cost: { state: "known", amount_micros: "0" },
  signature,
  created_at: "2026-12-23T11:59:00.000Z",
  decided_at: "2026-12-23T11:59:02.000Z",
});
function api(...signatures: unknown[]): VerificationApi {
  return {
    getVerification: (id) => {
      const s = signatures.shift();
      if (s === undefined) return new Promise(() => undefined);
      return Promise.resolve(readVerification(answer(id, s), id));
    },
  };
}

describe.each(WORKSPACES)("/v $id", ({ id, kid }) => {
  it("the signature's status region stays mounted from pending to signed", async () => {
    render(
      <VerificationPage api={api("pending", { kid, jws: "aA.bB.cC" })} id={id} signWaits={[1]} />,
    );
    const region = await screen.findByText("Not signed yet. This page checks again by itself.");
    await screen.findByText(kid);
    expect(region.isConnected).toBe(true);
    expect(region.getAttribute("role")).toBe("status");
    expect(region.textContent).toBe(`Signed, key ${kid}`);
  });

  it("Check again: the focus stays on the page, not <body>", async () => {
    render(<VerificationPage api={api("pending")} id={id} signWaits={[]} />);
    fireEvent.click(await screen.findByRole("button", { name: "Check again" }));
    await screen.findByText("Loading the verification…");
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.className).toBe("verification-body");
  });
});

describe.each(WORKSPACES)("/r of $host", ({ host }) => {
  it.each([
    "2026-13-45T99:99:99Z",
    // Days the calendar does not have, which `Date.parse` rolls over (C10 T18).
    "2026-02-30T10:00:00Z",
    "2026-04-31T10:00:00Z",
    "2026-02-29T10:00:00Z",
    "2026-12-24T24:00:00Z",
  ])("a connector read at %s: shown as given, never another date or NaN", async (at) => {
    const body = {
      schema: "levyrail.public_receipt.v1",
      action_id: "00000000-0000-4000-8000-000000000a01",
      type: "notion.update_page",
      snapshot: { hash: "a".repeat(64) },
      target: { host },
      verification: {
        checks: [{ check: "connector_read", result: "pass", checked_at: at }],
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
    expect(document.body.textContent).not.toContain("NaN");
    expect(screen.getByText(`Read at the source, ${at}`)).toBeTruthy();
    expect(document.querySelector("time")).toBeNull();
  });
});
