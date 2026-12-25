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
const receipt = (org: string, host: string, over: Record<string, unknown> = {}) => ({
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
  ...over,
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

function clientFor(org: string, host: string, over: Record<string, unknown> = {}) {
  const id = `pub_${org}`;
  const client = createApiClient(
    (url) => {
      const key = url instanceof Request ? url.url : url.toString();
      const body =
        key === `/public/receipts/${id}` ? receipt(org, host, over) : key === KEYS ? JWKS : null;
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
  return client;
}
function show(
  org: string,
  host: string,
  verifier: ReceiptVerifier | undefined,
  over: Record<string, unknown> = {},
) {
  return render(
    <PublicReceiptPage
      client={clientFor(org, host, over)}
      publicId={`pub_${org}`}
      signatureCheck={verifier && { verifier, expectedIssuer: ISS }}
    />,
  );
}
const HOW = /^Anyone can check this receipt/;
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

describe.each(ORGS)("org $org: 'Anyone can check…' only on a signed receipt", ({ org, host }) => {
  it("signed: the line is there", async () => {
    show(org, host, undefined);
    await screen.findByText(`${LIMIT}.`);
    expect(screen.getByText(HOW)).toBeTruthy();
  });

  it("unsigned (no signatures): no line", async () => {
    show(org, host, undefined, { signatures: undefined, unsigned_reason: undefined });
    await screen.findByText(`${LIMIT}.`);
    expect(screen.queryByText(HOW)).toBeNull();
  });

  it("host_private: no line, its own sentence instead", async () => {
    show(org, host, undefined, { signatures: [], unsigned_reason: "host_private" });
    await screen.findByText(`${LIMIT}. The signature is held privately by the owner.`);
    expect(screen.queryByText(HOW)).toBeNull();
  });
});

describe("C13: another receipt in the same page starts with no claim", () => {
  it("org a passed; org b, still checking, gets the plain sentence", async () => {
    let n = 0;
    const verifier: ReceiptVerifier = () =>
      ++n === 1 ? Promise.resolve(valid("valid", ORGS[0].host)) : new Promise(() => undefined);
    const check = { verifier, expectedIssuer: ISS };
    const { rerender } = render(
      <PublicReceiptPage
        client={clientFor("a", ORGS[0].host)}
        publicId="pub_a"
        signatureCheck={check}
      />,
    );
    await screen.findByText(MADE_IT);
    rerender(
      <PublicReceiptPage
        client={clientFor("b", ORGS[1].host)}
        publicId="pub_b"
        signatureCheck={check}
      />,
    );
    await screen.findByText(ORGS[1].host);
    await screen.findByText("Checking the signature…");
    expect(screen.getByText(`${LIMIT}.`)).toBeTruthy();
    expect(page()).not.toContain("made it");
  });
});
