// The public receipt page at /r checks signatures with the real verifier of ADR-018 §6
// (`verifyReceiptSignatures` of @levyrail/sdk), against the issuer this build names in
// `VITE_RECEIPT_ISSUER`.
// - Unset, or not a bare https origin: no check. Signed receipts show no line, and the keys are
//   never asked.
// - Set: C3's shared vectors (tests/contract/fixtures/signed-receipts, TEST keys only) read
//   "Signed by Levyrail"; a newer valid version over an earlier one signed by a revoked key adds
//   the note "an earlier version's signature used a revoked key" (ADR-018 §7, `earlier_revoked`).
// - Another issuer, a keys file naming another issuer or none, content the payload does not hold,
//   or a signature moved from one receipt to another all read "does not check out", never
//   "signed". A host the signed payload does not hold is shown, and said to be unsigned.
// Two receipts (rule 16): C3's vectors sign one action (`…1a01`) on shop-a.example.com and of a
// type without a host; a signature moved to another action (`…1a02`) does not check out, and one
// moved between the two receipts of `…1a01` does not either. The vectors carry no org: the page is
// public and reads no tenant scope.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../src/api.js";
import { sdkVerifier } from "../src/receipt-check.js";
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
/** A receipt on shop-a.example.com, and one of another type with no host (one action). */
const A = vector("valid on the public receipt");
const B = vector("a public receipt of another type, without execution or status");

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

/** A signed-out reader at /r/<id>: the receipts by public id, the test keys, every request kept. */
function open(publicId: string, receipts: Record<string, unknown>, keys: unknown = jwks.main) {
  const calls: string[] = [];
  window.history.replaceState(null, "", `/r/${publicId}`);
  const client = createApiClient(
    (url) => {
      const key = url instanceof Request ? url.url : url.toString();
      calls.push(key);
      if (key === KEYS) return Promise.resolve(json(keys));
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

/** One of C3's private-receipt vectors in the public receipt's shape (ADR-018a §2.5). */
const publicOf = (name: string): Record<string, unknown> => {
  const priv = { ...vector(name) };
  delete priv.evidence_level;
  const verification = priv.verification as { status: string; results: unknown[] };
  const target = priv.target as { host?: string } | undefined;
  return {
    ...priv,
    schema: "levyrail.public_receipt.v1",
    ...(target?.host === undefined ? {} : { target: { host: target.host } }),
    verification: { status: verification.status, checks: verification.results },
  };
};
type Key = Record<string, unknown>;
const mainKeys = jwks.main as { keys: readonly Key[] } & Key;
const REVOKED = "lr-202612-611b1b3c";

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

  it("one receipt's signature shown on the other's: does not check out", async () => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    open("pub_b", { pub_b: { ...B, signatures: A.signatures } });
    const note = await lineSaying("This signature does not check out");
    expect(note.textContent).not.toContain("Signed by Levyrail");
  });

  it("a revoked key: no longer trusted, with the key set's own date", async () => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    // A revoked key gives no payload, so the shape of the receipt shown is never compared. An
    // earlier key in the set, revoked on another day, must not lend its date.
    const decoy = {
      ...mainKeys.keys.find((k) => k.kid === "lr-202612-c103ab72"),
      kid: "lr-202612-0000dec0",
      status: "revoked",
      revoked_at: "2026-12-01T00:00:00.000Z",
    };
    open(
      "pub_r",
      { pub_r: publicOf("a revoked key") },
      { ...mainKeys, keys: [decoy, ...mainKeys.keys] },
    );
    const note = await lineSaying(
      "Signature no longer trusted: Levyrail revoked this key on 2026-12-20",
    );
    expect(note.textContent).not.toContain("Signed by Levyrail");
  });

  it("a revoked key the set gives no date for: revoked, no date", async () => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    const keys = mainKeys.keys.map((k) => (k.kid === REVOKED ? { ...k, revoked_at: null } : k));
    open("pub_r", { pub_r: publicOf("a revoked key") }, { ...mainKeys, keys });
    const note = await lineSaying("Signature no longer trusted: Levyrail revoked this key");
    expect(note.textContent).not.toContain(" on 20");
    expect(note.textContent).not.toContain("Signed by Levyrail");
  });

  it.each([
    ["v1 by a revoked key, v2 valid", false],
    ["v1 by a revoked key, v2 by a retired key", true],
  ])("%s: signed, with the earlier revoked key noted", async (name, retired) => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    open("pub_e", { pub_e: publicOf(name) });
    const note = await lineSaying("Signed by Levyrail (version 2)");
    expect(note.textContent).toContain("Note: an earlier version's signature used a revoked key.");
    expect(note.textContent.includes(", key since retired")).toBe(retired);
  });

  it("a valid signature with no earlier revoked key: no note", async () => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    open("pub_a", both);
    const note = await lineSaying("Signed by Levyrail (version 1)");
    expect(note.textContent).not.toContain("revoked");
    expect(note.textContent).not.toContain("not part of the signature.");
  });

  it("a generic action's host the payload does not sign: shown, said to be unsigned", async () => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    open("pub_g", {
      pub_g: vector(
        "a public receipt of a generic action showing a host the payload does not sign",
      ),
    });
    const note = await lineSaying("Signed by Levyrail (version 1)");
    expect(note.textContent).toContain("The target shown is not part of the signature.");
  });

  it("a cms.publish_post payload without target under a shown host: does not check out", async () => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    open("pub_m", { pub_m: vector("a payload without target, a public receipt with a host") });
    const note = await lineSaying("This signature does not check out");
    expect(note.textContent).not.toContain("Signed by Levyrail");
    expect(note.textContent).not.toContain("not part of the signature");
  });

  it("a signature moved to another action: does not check out", async () => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    open("pub_y", { pub_y: publicOf("X's JWS on receipt Y") });
    const note = await lineSaying("This signature does not check out");
    expect(note.textContent).not.toContain("Signed by Levyrail");
  });

  it.each([
    ["names another issuer", jwks as unknown as { other_issuer: unknown }, "other_issuer"],
    ["names no issuer", jwks as unknown as { no_issuer: unknown }, "no_issuer"],
  ] as const)("a keys file that %s: does not check out", async (_case, all, name) => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    open("pub_a", both, (all as Record<string, unknown>)[name]);
    const note = await lineSaying("This signature does not check out");
    expect(note.textContent).not.toContain("Signed by Levyrail");
  });

  it("an older version signed, the content newer: not signed yet, version 1 named", async () => {
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    open("pub_o", { pub_o: vector("reason set on the public receipt") });
    const note = await lineSaying(
      "Not signed yet: this content is newer than version 1, which was signed by Levyrail",
    );
    expect(note.textContent).toContain("What is shown here is not covered by that signature.");
  });

  it.each([
    ["no options", undefined],
    ["no issuer", {}],
    ["an empty issuer", { expectedIssuer: "" }],
  ])("sdkVerifier with %s: malformed, never the SDK's default issuer", async (_case, options) => {
    // A valid receipt for the SDK's default issuer: a fallback to it would read as valid.
    expect(await sdkVerifier(A, jwks.main, options as never)).toEqual({ verdict: "malformed" });
  });
});
