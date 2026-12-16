// The public receipt page at /r checks signatures with the real verifier of ADR-018 §6
// (`verifyReceiptSignatures` of @levyrail/sdk), against the issuer this build names in
// `VITE_RECEIPT_ISSUER`.
// - Unset, or not a bare https origin: no check. Signed receipts show no line, and the keys are
//   never asked.
// - Set: C3's shared vectors (tests/contract/fixtures/signed-receipts, TEST keys only) read
//   "Signed by Levyrail"; a newer valid version over an earlier one signed by a revoked key adds
//   the note "an earlier version's signature used a revoked key" (ADR-018 §7, `earlier_revoked`).
// - Another issuer, content the payload does not hold, or a signature moved from one receipt to
//   another all read "does not check out", never "signed".
// Two tenants (rule 16): receipts of two orgs on two sites, each checked against its own content.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../src/api.js";
import { Root } from "../src/Root.js";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
});

interface Vector {
  readonly name: string;
  readonly receipt: Record<string, unknown>;
}
const read = (file: string): unknown =>
  JSON.parse(
    // vitest runs in apps/web (vite.config.ts); the vectors are C3's, at the repository root
    readFileSync(
      join(process.cwd(), "../../tests/contract/fixtures/signed-receipts", file),
      "utf8",
    ),
  );
const { cases } = read("receipts.json") as { cases: readonly Vector[] };
const { jwks } = read("jws.json") as { jwks: { main: unknown } };
const vector = (name: string): Record<string, unknown> => {
  const found = cases.find((c) => c.name === name);
  if (found === undefined) throw new Error(`no vector "${name}"`);
  return found.receipt;
};

/** The issuer the vectors were signed for (generate_jws.py): a test key, never Levyrail's. */
const ISSUER = "https://api.levyrail.com";
const KEYS = "/.well-known/levyrail-receipt-keys.json";
/** Org A's receipt on shop-a.example.com, and org B's of another type with no host. */
const A = vector("valid on the public receipt");
const B = vector("a public receipt of another type, without execution or status");

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

/** A signed-out reader at /r/<id>: the receipts by public id, the test keys, every request kept. */
function open(publicId: string, receipts: Record<string, unknown>) {
  const calls: string[] = [];
  window.history.replaceState(null, "", `/r/${publicId}`);
  const client = createApiClient(
    (url) => {
      const key = url instanceof Request ? url.url : url.toString();
      calls.push(key);
      if (key === KEYS) return Promise.resolve(json(jwks.main));
      const id = /^\/public\/receipts\/(.+)$/.exec(key)?.[1];
      const r = id === undefined ? undefined : receipts[id];
      return r === undefined ? Promise.reject(new TypeError("network")) : Promise.resolve(json(r));
    },
    () => "",
  );
  render(<Root client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
  return calls;
}
/** The signature line once it says `words`: the element is replaced when the check finishes. */
const lineSaying = (words: string) =>
  vi.waitFor(() => {
    const note = screen.getByRole("group", { name: "Signature" });
    expect(note.textContent).toContain(words);
    return note;
  });
const both = { pub_a: A, pub_b: B };

describe("public receipt: the verifier is wired at /r", () => {
  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["http", "http://api.levyrail.com"],
    ["a trailing slash", "https://api.levyrail.com/"],
    ["a path", "https://api.levyrail.com/v1"],
    ["user info", "https://x@api.levyrail.com"],
  ])("issuer %s: no check, no line, the keys never asked", async (_case, issuer) => {
    if (issuer !== undefined) vi.stubEnv("VITE_RECEIPT_ISSUER", issuer);
    const calls = open("pub_a", both);
    await screen.findByRole("heading", { level: 1, name: "Levyrail receipt" });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("group", { name: "Signature" })).toBeNull();
    expect(calls).not.toContain(KEYS);
  });

  it.each([
    ["org A, shop-a.example.com", "pub_a"],
    ["org B, no host", "pub_b"],
  ])("%s: a valid signature reads Signed by Levyrail", async (_case, id) => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    const calls = open(id, both);
    const note = await lineSaying("Signed by Levyrail (version 1)");
    expect(note.textContent).toContain("lr-202612-1a61e8bc");
    expect(calls).toContain(KEYS);
    expect(calls).toContain(`/public/receipts/${id}`);
    expect(calls.filter((c) => c.startsWith("/public/receipts/"))).toEqual([
      `/public/receipts/${id}`,
    ]);
  });

  it("another configured issuer: the same receipt does not check out", async () => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", "https://api.levyrail.example");
    open("pub_a", both);
    const note = await lineSaying("This signature does not check out");
    expect(note.textContent).not.toContain("Signed by Levyrail");
  });

  it("content the payload does not hold: does not check out", async () => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    open("pub_x", {
      pub_x: vector("a public receipt with a check the payload does not hold"),
    });
    const note = await lineSaying("This signature does not check out");
    expect(note.textContent).not.toContain("Signed by Levyrail");
  });

  it("org A's signature shown on org B's receipt: does not check out", async () => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    open("pub_b", { pub_b: { ...B, signatures: A.signatures } });
    const note = await lineSaying("This signature does not check out");
    expect(note.textContent).not.toContain("Signed by Levyrail");
  });

  it("a revoked key: no longer trusted, with the key set's own date", async () => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    // C3's private-receipt vector, shown as a public receipt: a revoked key gives no payload, so
    // the shape of the receipt shown is never compared.
    const revoked = vector("a revoked key");
    const verification = revoked.verification as { status: string; results: unknown[] };
    open("pub_r", {
      pub_r: {
        ...revoked,
        schema: "levyrail.public_receipt.v1",
        target: { host: "shop-a.example.com" },
        verification: { status: verification.status, checks: verification.results },
      },
    });
    const note = await lineSaying(
      "Signature no longer trusted: Levyrail revoked this key on 2026-12-20",
    );
    expect(note.textContent).not.toContain("Signed by Levyrail");
  });

  it.each([
    ["v1 by a revoked key, v2 valid", "Signed by Levyrail (version 2)"],
    ["v1 by a revoked key, v2 by a retired key", "Signed by Levyrail (version 2)"],
  ])("%s: signed, with the earlier revoked key noted", async (name, words) => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    // C3's private-receipt vectors in the public receipt's shape (ADR-018 §2.5): the target's
    // host, the verification results as checks, no evidence level.
    const priv = { ...vector(name) };
    delete priv.evidence_level;
    const verification = priv.verification as { status: string; results: unknown[] };
    const target = priv.target as { host: string };
    open("pub_e", {
      pub_e: {
        ...priv,
        schema: "levyrail.public_receipt.v1",
        target: { host: target.host },
        verification: { status: verification.status, checks: verification.results },
      },
    });
    const note = await lineSaying(words);
    expect(note.textContent).toContain("Note: an earlier version's signature used a revoked key.");
  });

  it("a valid signature with no earlier revoked key: no note", async () => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    open("pub_a", both);
    const note = await lineSaying("Signed by Levyrail (version 1)");
    expect(note.textContent).not.toContain("revoked");
  });

  it("an older version signed, the content newer: not signed yet, version 1 named", async () => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    open("pub_o", { pub_o: vector("reason set on the public receipt") });
    const note = await lineSaying(
      "Not signed yet: this content is newer than version 1, which was signed by Levyrail",
    );
    expect(note.textContent).toContain("What is shown here is not covered by that signature.");
  });
});
