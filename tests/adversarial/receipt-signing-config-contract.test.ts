import { createHash, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readSigningConfig } from "../../apps/worker/src/receipt-signing.js";

describe("receipt signer configuration (ADR-018a §2.2)", () => {
  it.each(["development", "staging", "production"] as const)(
    "reports a fixed, redacted reason for a malformed key in %s",
    (runtime) => {
      const marker = "test-only-not-a-secret";
      const result = readSigningConfig({ LEVYRAIL_RECEIPT_SIGNING_KEY: marker }, runtime);
      expect(result).toEqual({ state: "off", kid: null, reason: "key_malformed" });
      expect(JSON.stringify(result)).not.toContain(marker);
    },
  );

  it("refuses an Ed25519 key followed by extra bytes", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const der = privateKey.export({ type: "pkcs8", format: "der" });
    const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    const suffix = createHash("sha256").update(raw).digest("hex").slice(0, 8);
    const kid = `lr-202612-${suffix}`;
    const env = {
      LEVYRAIL_RECEIPT_ISSUER: "https://issuer.example.test",
      LEVYRAIL_RECEIPT_SIGNING_KID: kid,
      LEVYRAIL_RECEIPT_SIGNING_KEY: der.toString("base64"),
    };
    expect(der).toHaveLength(48);
    expect(readSigningConfig(env, "production").state).toBe("configured");
    const extended = Buffer.concat([der, Buffer.of(0)]).toString("base64");
    expect(
      readSigningConfig({ ...env, LEVYRAIL_RECEIPT_SIGNING_KEY: extended }, "production"),
    ).toEqual({
      state: "off",
      kid,
      reason: "key_malformed",
    });
  });
});
