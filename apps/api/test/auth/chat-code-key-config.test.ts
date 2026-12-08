// F2 §2 / spec §4.15: `LEVYRAIL_CHAT_CODE_KEY` is the HMAC key of the chat link codes. Absent: the
// chat routes are not registered. Present: at least 32 bytes of base64, never the same value as
// another key (one leak must not open two things), and never echoed in an error.
import { describe, expect, it } from "vitest";
import { AuthConfigError, loadAuthConfig } from "../../src/auth/config.js";

const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const deployed = {
  LEVYRAIL_ENV: "production",
  DATABASE_URL: URL_,
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
};
const key = (fill: number, n = 32) => Buffer.alloc(n, fill).toString("base64");

describe("LEVYRAIL_CHAT_CODE_KEY", () => {
  it("is absent by default: no chat key, so the chat routes are not registered", () => {
    expect(loadAuthConfig(deployed, "production", URL_).chatCodeKey).toBeNull();
  });

  it("is read as the decoded bytes", () => {
    const k = loadAuthConfig(
      { ...deployed, LEVYRAIL_CHAT_CODE_KEY: key(7) },
      "production",
      URL_,
    ).chatCodeKey;
    expect(k).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(k as Uint8Array)).toEqual(Buffer.alloc(32, 7));
  });

  it("accepts 44 characters from Render's generator (32 bytes) and anything longer", () => {
    expect(
      loadAuthConfig({ ...deployed, LEVYRAIL_CHAT_CODE_KEY: key(9, 33) }, "production", URL_)
        .chatCodeKey,
    ).not.toBeNull();
  });

  it.each([
    ["empty", ""],
    ["blank", "   "],
    ["not base64", "chat-canary-!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!"],
    ["31 bytes", key(5, 31)],
    ["text of 40 characters", "chat-canary-".padEnd(40, "c")],
  ])("refuses %s, naming the variable and never the value", (_n, v) => {
    let message = "";
    try {
      loadAuthConfig({ ...deployed, LEVYRAIL_CHAT_CODE_KEY: v }, "production", URL_);
    } catch (e) {
      expect(e).toBeInstanceOf(AuthConfigError);
      message = (e as Error).message;
    }
    expect(message).toMatch(/LEVYRAIL_CHAT_CODE_KEY/);
    expect(message).not.toMatch(/canary/);
  });

  it("refuses a value equal to the session secret or the IP hash key", () => {
    for (const other of ["LEVYRAIL_SESSION_SECRET", "LEVYRAIL_IP_HASH_KEY"]) {
      const same = key(3, 40);
      expect(() =>
        loadAuthConfig(
          { ...deployed, [other]: same, LEVYRAIL_CHAT_CODE_KEY: same },
          "production",
          URL_,
        ),
      ).toThrow(/LEVYRAIL_CHAT_CODE_KEY must differ/);
    }
  });
});
