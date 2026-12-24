// ADR-032 §3.5: LEVYRAIL_VERIFY_HASH_KEY at start-up. Set but unusable: the process refuses to start
// and the error never carries the value. Unset: it starts (the verify-only route, a later PR, answers
// 503). Usable: it starts. Same pattern as ready-env.test.ts: development, a lazy pool on a closed port.
import { describe, expect, it } from "vitest";
import { startupDiagnostic } from "../src/main.js";
import { VerifyHashKeyError } from "../src/verification-ports.js";

const base = {
  LEVYRAIL_ENV: "development",
  DATABASE_URL: "postgres://runtime:pw-canary-77@127.0.0.1:1/none",
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
  PORT: "0",
};

describe("main() and LEVYRAIL_VERIFY_HASH_KEY", () => {
  it("a key that is not 64 lower-case hex digits refuses start-up, without the value", async () => {
    const { main } = await import("../src/main.js");
    const bad = "Canary-Not-Hex-Qx7Lm2Vt9Rz4";
    const err: unknown = await main({ ...base, LEVYRAIL_VERIFY_HASH_KEY: bad }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(VerifyHashKeyError);
    expect(String(err)).not.toContain(bad);
    // what the entry point prints names the variable (the operator can act on it), never the value
    expect(startupDiagnostic(err)).toContain("LEVYRAIL_VERIFY_HASH_KEY");
    expect(startupDiagnostic(err)).not.toContain(bad);
  });

  it("the vault's own key is refused", async () => {
    const { main } = await import("../src/main.js");
    const same = "ab".repeat(32);
    const err: unknown = await main({
      ...base,
      LEVYRAIL_VERIFY_HASH_KEY: same,
      LEVYRAIL_PII_KEK: same,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VerifyHashKeyError);
    expect(startupDiagnostic(err)).toContain("must differ from LEVYRAIL_PII_KEK");
  });

  it.each([
    ["unset", {}],
    [
      "usable",
      {
        LEVYRAIL_VERIFY_HASH_KEY:
          "0011223344556677889900112233445566778899aabbccddeeff001122334455",
      },
    ],
  ])("%s: the process starts", async (_name, extra) => {
    const { main } = await import("../src/main.js");
    const api = await main({ ...base, ...extra });
    try {
      expect(api.port).toBeGreaterThan(0);
    } finally {
      await api.close();
    }
  });
});
