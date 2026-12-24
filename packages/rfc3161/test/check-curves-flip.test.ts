import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkTimestampResponse, type CheckTimestampExpectation } from "../src/check.js";

// The chains of `check-curves.test.ts`, with one byte of an embedded certificate's own signature
// changed (the last byte of a certificate's DER is the last byte of its signature). An answer whose
// issuing CA no longer verifies under its root is `untrusted_tsa`, never `ok`; a unit certificate
// that no longer matches the one the signer named is `signer_cert_mismatch`. (A review nit of
// ADR-035 §3.3 7-8: the curves are accepted, and a broken signature on each curve is refused.)
const dir = join(import.meta.dirname, "vectors");
const json = (name: string): Record<string, string> =>
  JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, string>;
const vectors = json("vectors.json");
const GEN = new Date(json("curves.json")["gen_time"] ?? "");
const bytes = (hex: string | undefined): Uint8Array =>
  Uint8Array.from(Buffer.from(hex ?? "", "hex"));

const expectation = (root: string): CheckTimestampExpectation => ({
  root: bytes(vectors["root_hex"]),
  nonce: bytes(vectors["nonce_hex"]),
  policyOid: vectors["policy_oid"] ?? "",
  builtAt: new Date(GEN.getTime() - 300_000),
  now: new Date(GEN.getTime() + 1_000),
  trustAnchorsPem: readFileSync(join(dir, root), "utf8"),
});

/** The end of each embedded certificate (`30 82 LL LL 30 82 ...`: a SEQUENCE of a SEQUENCE). */
const certificateEnds = (tsr: Uint8Array): number[] => {
  const ends: number[] = [];
  for (let i = 0; i + 6 < tsr.length; i++)
    if (tsr[i] === 0x30 && tsr[i + 1] === 0x82 && tsr[i + 4] === 0x30 && tsr[i + 5] === 0x82)
      ends.push(i + 4 + (((tsr[i + 2] ?? 0) << 8) | (tsr[i + 3] ?? 0)));
  return ends;
};

const outcome = async (tsr: Uint8Array, label: string): Promise<string> => {
  const result = await checkTimestampResponse(tsr, expectation(`curves-${label}-root.crt`));
  return result.ok ? "ok" : result.reason;
};

describe.each(["sk-like", "p384", "p521"])("a changed signature byte in the %s answer", (label) => {
  const original = new Uint8Array(readFileSync(join(dir, `curves-${label}.tsr`)));

  it("is found in a unit certificate and an issuing CA certificate (the control is accepted)", async () => {
    expect(await outcome(original, label)).toBe("ok");
    const ends = certificateEnds(original);
    expect(ends).toHaveLength(2);
    expect(ends.every((end) => end <= original.length)).toBe(true);
  });

  it("in the issuing CA's certificate is untrusted_tsa", async () => {
    const [, caEnd] = certificateEnds(original);
    const changed = original.slice();
    changed[(caEnd ?? 0) - 1] = (changed[(caEnd ?? 0) - 1] ?? 0) ^ 0x01;
    expect(await outcome(changed, label)).toBe("untrusted_tsa");
  });

  it("in the unit's certificate is signer_cert_mismatch", async () => {
    const [unitEnd] = certificateEnds(original);
    const changed = original.slice();
    changed[(unitEnd ?? 0) - 1] = (changed[(unitEnd ?? 0) - 1] ?? 0) ^ 0x01;
    expect(await outcome(changed, label)).toBe("signer_cert_mismatch");
  });
});
