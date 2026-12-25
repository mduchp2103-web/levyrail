// Attack file for #2230: "the signature shows Levyrail made it" is said only after this page's own
// check passed. Every verifier answer that is not a clean pass, every field of a pass that is
// off by one, and a verifier that throws, returns junk or never answers: the plain sentence, never
// the clause. Two tenants on two hosts.
import { cleanup, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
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

type Obj = Record<string, unknown>;
const receipt = (org: string, host: string, over: Obj = {}): Obj => ({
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
const verdict = (host: string, over: Obj = {}): Obj => ({
  verdict: "valid",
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
  ...over,
});

function show(
  org: string,
  host: string,
  verifier: ReceiptVerifier,
  over: Obj = {},
  strict = false,
) {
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
  const page = (
    <PublicReceiptPage
      client={client}
      publicId={id}
      signatureCheck={{ verifier, expectedIssuer: ISS }}
    />
  );
  return render(strict ? <StrictMode>{page}</StrictMode> : page);
}
const settle = async () => {
  await screen.findByText(/Checked by Levyrail at the source/);
  await new Promise<void>((r) => setTimeout(r, 30));
};
const saysMadeIt = () => document.body.textContent.includes("made it");

describe.each(ORGS)("org $org", ({ org, host }) => {
  it("control: a clean pass says it, also under StrictMode", async () => {
    show(org, host, () => Promise.resolve(verdict(host)));
    await screen.findByText(MADE_IT);
    cleanup();
    show(org, host, () => Promise.resolve(verdict(host)), {}, true);
    await screen.findByText(MADE_IT);
  });

  const VERDICTS: [string, Obj][] = [
    ["invalid_signature", { verdict: "invalid_signature" }],
    ["unknown_kid", { verdict: "unknown_kid" }],
    ["malformed", { verdict: "malformed" }],
    ["wrong_issuer", { verdict: "wrong_issuer" }],
    ["payload_mismatch", { verdict: "payload_mismatch" }],
    ["key_revoked", { verdict: "key_revoked", revoked_at: "2026-12-01T00:00:00Z" }],
    ["unsigned", { verdict: "unsigned", unsigned_reason: "host_private" }],
    ["a verdict nobody knows", { verdict: "valid_anchored_elsewhere" }],
    ["VALID in capitals", { ...verdict(host), verdict: "VALID" }],
    ["valid with a trailing space", { ...verdict(host), verdict: "valid " }],
    ["no verdict", {}],
    ["older_version_signed", { verdict: "older_version_signed", version: 1, inner: "valid" }],
  ];
  it.each(VERDICTS)("%s: the plain sentence, never the clause", async (_n, v) => {
    show(org, host, () => Promise.resolve(v));
    await settle();
    expect(saysMadeIt()).toBe(false);
  });

  const OFF: [string, (host: string) => Obj][] = [
    ["no version", (h) => ({ ...verdict(h), version: undefined })],
    ["version 0", (h) => ({ ...verdict(h), version: 0 })],
    ["version as a string", (h) => ({ ...verdict(h), version: "1" })],
    ["version 1.5", (h) => ({ ...verdict(h), version: 1.5 })],
    ["no kid", (h) => ({ ...verdict(h), kid: undefined })],
    ["empty kid", (h) => ({ ...verdict(h), kid: "" })],
    ["kid of another key", (h) => ({ ...verdict(h), kid: "k2" })],
    ["older_revoked not a boolean", (h) => ({ ...verdict(h), older_revoked: "no" })],
    ["no payload", (h) => ({ ...verdict(h), payload: undefined })],
    [
      "payload of another issuer",
      (h) =>
        verdict(h, { payload: { ...(verdict(h)["payload"] as Obj), iss: "https://evil.example" } }),
    ],
    [
      "payload of another version",
      (h) => verdict(h, { payload: { ...(verdict(h)["payload"] as Obj), receipt_version: 2 } }),
    ],
  ];
  it.each(OFF)("a pass with %s: the clause is not said", async (_n, make) => {
    show(org, host, () => Promise.resolve(make(host)));
    await settle();
    expect(saysMadeIt()).toBe(false);
  });

  const RECEIPTS: [string, Obj][] = [
    ["a set unsigned_reason", { unsigned_reason: "not_signed_yet" }],
    [
      "a newer signature label than the verified version",
      {
        signatures: [
          { receipt_version: 2, kid: "k1", jws: "h.p.s", signed_at: "2026-12-23T10:03:00Z" },
        ],
      },
    ],
    [
      "no label for the verified kid",
      {
        signatures: [
          { receipt_version: 1, kid: "k9", jws: "h.p.s", signed_at: "2026-12-23T10:03:00Z" },
        ],
      },
    ],
    [
      "a label with no signing time",
      { signatures: [{ receipt_version: 1, kid: "k1", jws: "h.p.s" }] },
    ],
    [
      "a label with a signing time that is not an instant",
      { signatures: [{ receipt_version: 1, kid: "k1", jws: "h.p.s", signed_at: "yesterday" }] },
    ],
    [
      "a label whose version is a string",
      {
        signatures: [
          { receipt_version: "1", kid: "k1", jws: "h.p.s", signed_at: "2026-12-23T10:03:00Z" },
        ],
      },
    ],
  ];
  it.each(RECEIPTS)(
    "a clean pass of a receipt with %s: the clause is not said",
    async (_n, over) => {
      show(org, host, () => Promise.resolve(verdict(host)), over);
      await settle();
      expect(saysMadeIt()).toBe(false);
    },
  );

  const JUNK: [string, ReceiptVerifier][] = [
    [
      "throws at once",
      () => {
        throw new Error("boom");
      },
    ],
    ["rejects", () => Promise.reject(new Error("boom"))],
    ["answers null", () => Promise.resolve(null)],
    ["answers undefined", () => Promise.resolve(undefined)],
    ["answers a string", () => Promise.resolve("valid")],
    ["answers a list", () => Promise.resolve([verdict(host)])],
    ["answers a number", () => Promise.resolve(1)],
    [
      "answers a getter that throws",
      () =>
        Promise.resolve(
          Object.defineProperty({}, "verdict", {
            get() {
              throw new Error("x");
            },
          }),
        ),
    ],
    [
      "answers a verdict that changes on a second read",
      () => {
        let reads = 0;
        return Promise.resolve(
          Object.defineProperty({ ...verdict(host) }, "verdict", {
            get: () => (++reads === 1 ? "invalid_signature" : "valid"),
            enumerable: true,
          }),
        );
      },
    ],
    ["never answers", () => new Promise(() => undefined)],
  ];
  it.each(JUNK)("a verifier that %s: no clause", async (_n, verifier) => {
    show(org, host, verifier);
    await settle();
    expect(saysMadeIt()).toBe(false);
  });
});

describe("two receipts in one page", () => {
  it("a passing receipt, then another that fails, then the first again: the clause follows the receipt on screen", async () => {
    const calls: string[] = [];
    const verifier: ReceiptVerifier = (r) => {
      const host = (r as { target: { host: string } }).target.host;
      calls.push(host);
      return Promise.resolve(
        host === ORGS[0].host ? verdict(host) : { verdict: "invalid_signature" },
      );
    };
    const mk = (i: 0 | 1) => {
      const { org, host } = ORGS[i];
      const client = createApiClient(
        (url) => {
          const key = url instanceof Request ? url.url : url.toString();
          const body =
            key === `/public/receipts/pub_${org}` ? receipt(org, host) : key === KEYS ? JWKS : null;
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
      return (
        <PublicReceiptPage
          client={client}
          publicId={`pub_${org}`}
          signatureCheck={{ verifier, expectedIssuer: ISS }}
        />
      );
    };
    const { rerender } = render(mk(0));
    await screen.findByText(MADE_IT);
    rerender(mk(1));
    await screen.findByText(ORGS[1].host);
    await screen.findByText(/does not check out/);
    expect(saysMadeIt()).toBe(false);
    rerender(mk(0));
    await screen.findByText(ORGS[0].host);
    await screen.findByText(MADE_IT);
    expect(calls.length).toBeGreaterThanOrEqual(3);
  });

  it("no committed render shows the clause beside the second receipt, not even for one frame", async () => {
    const verifier: ReceiptVerifier = (r) => {
      const host = (r as { target: { host: string } }).target.host;
      return host === ORGS[0].host ? Promise.resolve(verdict(host)) : new Promise(() => undefined);
    };
    const mk = (i: 0 | 1) => {
      const { org, host } = ORGS[i];
      const client = createApiClient(
        (url) => {
          const key = url instanceof Request ? url.url : url.toString();
          const body =
            key === `/public/receipts/pub_${org}` ? receipt(org, host) : key === KEYS ? JWKS : null;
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
      return (
        <PublicReceiptPage
          client={client}
          publicId={`pub_${org}`}
          signatureCheck={{ verifier, expectedIssuer: ISS }}
        />
      );
    };
    const { rerender } = render(mk(0));
    await screen.findByText(MADE_IT);
    const frames: string[] = [];
    const watch = new MutationObserver(() => {
      const t = document.body.textContent;
      if (t.includes(ORGS[1].host)) frames.push(t.includes("made it") ? "CLAIM" : "plain");
    });
    watch.observe(document.body, { subtree: true, childList: true, characterData: true });
    rerender(mk(1));
    await screen.findByText(ORGS[1].host);
    await new Promise<void>((r) => setTimeout(r, 30));
    watch.disconnect();
    expect(frames.length).toBeGreaterThan(0);
    expect(frames).not.toContain("CLAIM");
  });
});
