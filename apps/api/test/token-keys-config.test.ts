// LEV-012 A5b (ADR-007 §2.3): the signing keys of execution tokens come only from the environment,
// are checked when the API starts, and a configuration error names the variable, never a key.
import { describe, expect, it } from "vitest";
import { ApiConfigError, loadApiConfig } from "../src/main.js";

const PEPPER = Buffer.alloc(32, 0x5a).toString("base64");
const good = {
  LEVYRAIL_ENV: "production",
  DATABASE_URL: "postgres://runtime:pw-canary-77@127.0.0.1:1/none",
  LEVYRAIL_API_KEY_PEPPER: PEPPER,
};
const KEY = Buffer.alloc(32, 7).toString("base64url");

describe("LEVYRAIL_TOKEN_KEYS and LEVYRAIL_TOKEN_ACTIVE_KID", () => {
  it("both unset: no token keys (the token route answers 503), everything else loads", () => {
    expect(loadApiConfig(good).tokenKeys).toBeNull();
  });

  it("both set: loaded, and the key cannot be read back from the config", () => {
    const c = loadApiConfig({
      ...good,
      LEVYRAIL_TOKEN_KEYS: `k1=${KEY}`,
      LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
    });
    expect(c.tokenKeys?.activeKid).toBe("k1");
    expect(JSON.stringify(c)).not.toContain(KEY);
  });

  it("one without the other, a short key or an unknown active kid refuses the start, naming the variable only", () => {
    const bad: Record<string, string>[] = [
      { LEVYRAIL_TOKEN_KEYS: `k1=${KEY}` },
      { LEVYRAIL_TOKEN_ACTIVE_KID: "k1" },
      { LEVYRAIL_TOKEN_KEYS: "k1=c2hvcnQ", LEVYRAIL_TOKEN_ACTIVE_KID: "k1" },
      { LEVYRAIL_TOKEN_KEYS: `k1=${KEY}`, LEVYRAIL_TOKEN_ACTIVE_KID: "k9" },
    ];
    for (const extra of bad) {
      let message = "";
      try {
        loadApiConfig({ ...good, ...extra });
      } catch (e) {
        expect(e).toBeInstanceOf(ApiConfigError);
        message = (e as Error).message;
      }
      expect(message).toMatch(/LEVYRAIL_TOKEN_/);
      expect(message).not.toContain(KEY);
    }
  });
});
