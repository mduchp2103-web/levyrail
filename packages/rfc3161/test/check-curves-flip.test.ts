import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkTimestampResponse, type CheckTimestampExpectation } from "../src/check.js";

// The chains of `check-curves.test.ts`, with one byte of an embedded certificate's own signature
// changed (the last byte of a certificate's DER is the last byte of its signature). A broken
// root-to-CA signature is `untrusted_tsa` (P-384 with SHA-384, P-521 with SHA-512); a changed unit
// certificate is `signer_cert_mismatch`, refused by its ESS hash before any certificate signature is
// read, so those cases say nothing about a curve. The unchanged answer stays `ok`. (Nit 1 of the
// independent review of #2096, ADR-035 §3.3 7-8.)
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

/** Each embedded certificate (`30 82 LL LL 30 82 ...`: a SEQUENCE of a SEQUENCE) as [start, end). */
const certificates = (tsr: Uint8Array): [number, number][] => {
  const found: [number, number][] = [];
  for (let i = 0; i + 6 < tsr.length; i++)
    if (tsr[i] === 0x30 && tsr[i + 1] === 0x82 && tsr[i + 4] === 0x30 && tsr[i + 5] === 0x82)
      found.push([i, i + 4 + (((tsr[i + 2] ?? 0) << 8) | (tsr[i + 3] ?? 0))]);
  return found;
};

const outcome = async (tsr: Uint8Array, label: string): Promise<string> => {
  const result = await checkTimestampResponse(tsr, expectation(`curves-${label}-root.crt`));
  return result.ok ? "ok" : result.reason;
};

const flipLastByte = (tsr: Uint8Array, which: number): Uint8Array => {
  const end = (certificates(tsr)[which] ?? [0, 0])[1];
  const changed = tsr.slice();
  changed[end - 1] = (changed[end - 1] ?? 0) ^ 0x01;
  return changed;
};

describe.each(["sk-like", "p384", "p521"])("a changed signature byte in the %s answer", (label) => {
  const original = new Uint8Array(readFileSync(join(dir, `curves-${label}.tsr`)));

  it("is found in a unit certificate and an issuing CA certificate (the control is accepted)", async () => {
    expect(await outcome(original, label)).toBe("ok");
    const [unit, ca, ...rest] = certificates(original);
    expect(rest).toHaveLength(0);
    // the slices are the two certificates: the unit's is no CA, the issuing CA's is one
    expect(new X509Certificate(original.slice(...(unit ?? [0, 0]))).ca).toBe(false);
    expect(new X509Certificate(original.slice(...(ca ?? [0, 0]))).ca).toBe(true);
  });

  it("in the issuing CA's certificate is untrusted_tsa", async () => {
    const changed = flipLastByte(original, 1);
    expect(await outcome(changed, label)).toBe("untrusted_tsa");
  });

  it("in the unit's certificate is signer_cert_mismatch", async () => {
    const changed = flipLastByte(original, 0);
    expect(await outcome(changed, label)).toBe("signer_cert_mismatch");
  });
});
