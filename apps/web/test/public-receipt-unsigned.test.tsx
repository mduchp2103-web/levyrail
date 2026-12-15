// The public receipt says why it is not signed (ADR-018 §7, api-spec §6.6, §6.6d).
// - `signatures: []` gives the case `unsigned_reason` names, in C5's SignatureNote: neutral words,
//   never an error, never "signed".
// - Absent fields (today's production: both are `planned`) show no line, as before.
// - Present signatures show no line either until the verifier of ADR-018 §6 is wired: a public
//   page says "signed" only once signing runs on production, and only the verifier may say it.
// - A `signatures` or `unsigned_reason` of the wrong type shows no line; the receipt still shows.
// Two tenants (rule 16): receipts of two orgs on two sites, each with its own case.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { PublicReceiptPage } from "../src/PublicReceipt.js";

afterEach(cleanup);

const receipt = (n: string, host: string, extra: Record<string, unknown>) => ({
  schema: "levyrail.public_receipt.v1",
  action_id: `00000000-0000-4000-8000-000000000${n}`,
  type: "cms.publish_post",
  snapshot: { hash: n.repeat(64 / n.length) },
  target: { host },
  verification: {
    checks: [{ check: "public_url", result: "pass", checked_at: "2026-12-01T00:00:01Z" }],
  },
  ...extra,
});
const A = (extra: Record<string, unknown>) => receipt("a01", "blog-a.example", extra);
const B = (extra: Record<string, unknown>) => receipt("b01", "shop-b.example", extra);

function show(answer: unknown, publicId = "pub_1") {
  const client = createApiClient(
    () =>
      Promise.resolve(
        new Response(JSON.stringify(answer), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    () => "",
  );
  return render(<PublicReceiptPage client={client} publicId={publicId} />);
}
const shown = () => screen.findByRole("heading", { name: "Levyrail receipt" });
const note = () => screen.queryByRole("group", { name: "Signature" });

describe("public receipt: not signed (ADR-018 §7)", () => {
  it.each([
    ["sandbox", "Sandbox actions are not signed"],
    ["held_for_review", "Not signed: held for review by Levyrail"],
    ["before_signing_started", "Not signed: issued before receipt signing started"],
    ["not_signed_yet", "Not signed yet"],
  ])("signatures [] with %s says %j, as a neutral note", async (reason, words) => {
    show(A({ signatures: [], unsigned_reason: reason }));
    await shown();
    expect(note()?.textContent).toBe(words);
    expect(note()?.getAttribute("data-tone")).toBe("neutral");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([["a_reason_added_later"], [null]])(
    "signatures [] with an unknown reason (%j) says plain 'Not signed'",
    async (reason) => {
      show(A({ signatures: [], unsigned_reason: reason }));
      await shown();
      expect(note()?.textContent).toBe("Not signed");
    },
  );

  it("absent fields (signing not on production yet) show no line, as before", async () => {
    show(A({}));
    await shown();
    expect(note()).toBeNull();
    expect(document.body.textContent).not.toMatch(/signed/i);
  });

  it("present signatures show no line until the verifier says what they are", async () => {
    const jws = { receipt_version: 1, kid: "k1", jws: "x.y.z", signed_at: "2026-12-01T00:00:03Z" };
    show(A({ signatures: [jws], unsigned_reason: null }));
    await shown();
    expect(note()).toBeNull();
    expect(document.body.textContent).not.toMatch(/signed/i);
  });

  it.each([
    ["signatures null", { signatures: null, unsigned_reason: "not_signed_yet" }],
    ["signatures an object", { signatures: {}, unsigned_reason: "not_signed_yet" }],
    ["signatures a string", { signatures: "", unsigned_reason: "not_signed_yet" }],
    ["unsigned_reason a number", { signatures: [], unsigned_reason: 3 }],
  ])("%s: no line, and the receipt is still shown", async (_, extra) => {
    show(A(extra));
    await shown();
    expect(note()).toBeNull();
    expect(screen.getByText("blog-a.example")).toBeTruthy();
  });

  it("two tenants: each receipt says its own case, nothing of the other", async () => {
    const view = show(A({ signatures: [], unsigned_reason: "sandbox" }), "pub_a");
    await shown();
    expect(note()?.textContent).toBe("Sandbox actions are not signed");
    view.unmount();
    show(B({ signatures: [], unsigned_reason: "held_for_review" }), "pub_b");
    await screen.findByText("shop-b.example");
    expect(note()?.textContent).toBe("Not signed: held for review by Levyrail");
    expect(document.body.textContent).not.toMatch(/blog-a\.example|Sandbox/);
  });
});
