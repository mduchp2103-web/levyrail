import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkTimestampResponse, type CheckTimestampExpectation } from "../src/check.js";

// Answers from chains of the curve and hash pairs a production authority is likely to use, made by
// `test/vectors/generate-curves.sh` (throw-away OpenSSL keys, public data, no legal value). The request is
// the one of `generate.sh`, so the root, the nonce and the policy come from `vectors.json`; the time of
// these answers is in `curves.json`.
const dir = join(import.meta.dirname, "vectors");
const json = (name: string): Record<string, string> =>
  JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, string>;
const vectors = json("vectors.json");
const GEN = new Date(json("curves.json")["gen_time"] ?? "");
const read = (name: string): Uint8Array => new Uint8Array(readFileSync(join(dir, name)));
const pem = (name: string): string => readFileSync(join(dir, name), "utf8");
const bytes = (hex: string | undefined): Uint8Array =>
  Uint8Array.from(Buffer.from(hex ?? "", "hex"));

const expectation = (root: string): CheckTimestampExpectation => ({
  root: bytes(vectors["root_hex"]),
  nonce: bytes(vectors["nonce_hex"]),
  policyOid: vectors["policy_oid"] ?? "",
  builtAt: new Date(GEN.getTime() - 300_000),
  now: new Date(GEN.getTime() + 1_000),
  trustAnchorsPem: pem(root),
});

const outcome = async (file: string, root: string): Promise<string> => {
  const result = await checkTimestampResponse(read(file), expectation(root));
  return result.ok ? "ok" : result.reason;
};

const CHAINS = [
  [
    "P-521 root, P-384 issuing CA, P-256 unit signing with SHA-256 (the shape of SK's 2024E unit)",
    "sk-like",
  ],
  ["P-384 root, issuing CA and unit, SHA-384 throughout", "p384"],
  ["P-521 root, issuing CA and unit, SHA-512 throughout", "p521"],
] as const;

describe("checkTimestampResponse: chains on P-256, P-384 and P-521 with SHA-256, SHA-384 and SHA-512 (ADR-035 §3.3 7–8)", () => {
  it.each(CHAINS)("accepts %s", async (_name, label) => {
    expect(await outcome(`curves-${label}.tsr`, `curves-${label}-root.crt`)).toBe("ok");
  });

  it.each(CHAINS)(
    "the same answer under another root is untrusted_tsa, so the vector reaches the chain check: %s",
    async (_name, label) => {
      expect(await outcome(`curves-${label}.tsr`, "other-ca.crt")).toBe("untrusted_tsa");
    },
  );

  it("an answer is not trusted under the root of a different chain of the same curve family", async () => {
    expect(await outcome("curves-p384.tsr", "curves-p521-root.crt")).toBe("untrusted_tsa");
    expect(await outcome("curves-p521.tsr", "curves-sk-like-root.crt")).toBe("untrusted_tsa");
  });
});
