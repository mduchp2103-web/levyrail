// "The signature shows Levyrail made it" is said only once this page's own check of the signature
// has passed (C7, levyrail-ops #4 8052412117; C13 8052424200; words C9 8052479679). A forged
// signature, a build without an issuer (no check) and a check still running get the plain sentence.
// Two tenants (rule 16): connector receipts of two orgs on two sites.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { PublicReceiptPage } from "../src/PublicReceipt.js";
import type { ReceiptVerifier } from "../src/receipt-verdict.js";

afterEach(cleanup);

const KEYS = "/.well-known/levyrail-receipt-keys.json";
const ISS = "https://api.levyrail.example";
const JWKS = { keys: [{ kty: "OKP", crv: "Ed25519", kid: "k1", x: "AAAA" }] };
const LIMIT =
  "Checked by Levyrail at the source with the owner's read-only access. You cannot repeat this check yourself";
const MADE_IT = `${LIMIT}; the signature shows Levyrail made it.`;

const ORGS = [
  { org: "a", host: "acme-a.notion.site" },
  { org: "b", host: "shop-b.myshopify.com" },
] as const;
const receipt = (org: string, host: string) => ({
  schema: "levyrail.public_receipt.v1",
  action_id: `00000000-0000-4000-8000-0000000000${org}${org}`,
  type: "notion.update_page",
  snapshot: { hash: org.repeat(64) },
  target: { host },
  verification: {
    checks: [{ check: "connector_read", result: "pass", checked_at: "2026-12-23T10:02:05.000Z" }],
  },
  signatures: [{ receipt_version: 1, kid: "k1", jws: "h.p.s", signed_at: "2026-12-23T10:03:00Z" }],
  unsigned_reason: null,
});
const valid = (verdict: "valid" | "valid_key_retired", host: string) => ({
  verdict,
  version: 1,
  kid: "k1",
  older_revoked: false,
  payload: {
    iss: ISS,
    receipt_version: 1,
    target: { host },
    execution: { status: "SUCCEEDED", closed_at: "2026-12-23T10:00:00.000Z" },
    verification: { status: "VERIFIED", evidence_level: "readback", checks: [] },
  },
});

function show(org: string, host: string, verifier: ReceiptVerifier | undefined) {
  const id = `pub_${org}`;
  const client = createApiClient(
    (url) => {
      const key = url instanceof Request ? url.url : url.toString();
      const body =
        key === `/public/receipts/${id}` ? receipt(org, host) : key === KEYS ? JWKS : null;
      return body === null
        ? Promise.reject(new TypeError("network"))
        : Promise.resolve(
            new Response(JSON.stringify(body), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          );
    },
    () => "",
  );
  render(
    <PublicReceiptPage
      client={client}
      publicId={id}
      signatureCheck={verifier && { verifier, expectedIssuer: ISS }}
    />,
  );
}
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const page = () => document.body.textContent;

describe.each(ORGS)("org $org: the made-it clause needs a passing check", ({ org, host }) => {
  it.each(["valid", "valid_key_retired"] as const)("%s: the clause is said", async (v) => {
    show(org, host, () => Promise.resolve(valid(v, host)));
    await screen.findByText(MADE_IT);
  });

  it("a forged signature (invalid_signature): the plain sentence", async () => {
    show(org, host, () => Promise.resolve({ verdict: "invalid_signature" }));
    await screen.findByText(/does not check out/);
    expect(screen.getByText(`${LIMIT}.`)).toBeTruthy();
    expect(page()).not.toContain("made it");
  });

  it("a build without an issuer (no check): the plain sentence", async () => {
    show(org, host, undefined);
    await screen.findByText(`${LIMIT}.`);
    await settle();
    expect(page()).not.toContain("made it");
  });

  it("while checking: the plain sentence", async () => {
    show(org, host, () => new Promise(() => undefined));
    await screen.findByText("Checking the signature…");
    expect(screen.getByText(`${LIMIT}.`)).toBeTruthy();
    expect(page()).not.toContain("made it");
  });
});
