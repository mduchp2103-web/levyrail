// ADR-005 §13 item 5: LEVYRAIL_CLIENT_ADDRESS_SOURCE and LEVYRAIL_WEB_FORWARD_SECRET at start-up, through
// loadAuthConfig: the default is the chain, a typo or a bad secret stops the start-up, and the message
// never holds a value. No tenant data (two tenants: N/A).
import { describe, expect, it } from "vitest";
import { CHAIN_SOURCE } from "../../src/auth/client-address.js";
import { AuthConfigError, loadAuthConfig } from "../../src/auth/config.js";

const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const SESSION = "session-canary-".padEnd(40, "s");
const IP_KEY = "iphash-canary-".padEnd(40, "i");
const FORWARD = "forward-canary-".padEnd(40, "f");
const deployed = {
  LEVYRAIL_ENV: "production",
  DATABASE_URL: URL_,
  LEVYRAIL_SESSION_SECRET: SESSION,
  LEVYRAIL_IP_HASH_KEY: IP_KEY,
  LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
};
const load = (extra: Record<string, string>) =>
  loadAuthConfig({ ...deployed, ...extra }, "production", URL_);

describe("client address source at start-up", () => {
  it("is the chain when nothing is set, and when the setting is empty or chain", () => {
    expect(load({}).clientAddress).toEqual(CHAIN_SOURCE);
    expect(load({ LEVYRAIL_CLIENT_ADDRESS_SOURCE: "" }).clientAddress).toEqual(CHAIN_SOURCE);
    expect(load({ LEVYRAIL_CLIENT_ADDRESS_SOURCE: "chain" }).clientAddress).toEqual(CHAIN_SOURCE);
  });

  it("names the header or the forwarder when set", () => {
    expect(load({ LEVYRAIL_CLIENT_ADDRESS_SOURCE: "true-client-ip" }).clientAddress).toEqual({
      kind: "header",
      header: "true-client-ip",
    });
    expect(
      load({ LEVYRAIL_CLIENT_ADDRESS_SOURCE: "forwarder", LEVYRAIL_WEB_FORWARD_SECRET: FORWARD })
        .clientAddress.kind,
    ).toBe("forwarder");
  });

  it("the forward secret must differ from every secret of the environment, by name (also one added later)", () => {
    const names = [
      "LEVYRAIL_SLACK_SIGNING_SECRET",
      "LEVYRAIL_OAUTH_GITHUB_CLIENT_SECRET",
      "LEVYRAIL_TOKEN_KEYS",
      "LEVYRAIL_VERIFY_HASH_KEY",
      "LEVYRAIL_PII_KEK",
      "LEVYRAIL_TELEGRAM_BOT_TOKEN",
      "LEVYRAIL_RUNTIME_ROLE_PASSWORD",
      "LEVYRAIL_NEXT_YEAR_SECRET",
    ];
    for (const name of names)
      expect(() => load({ [name]: FORWARD, LEVYRAIL_WEB_FORWARD_SECRET: FORWARD }), name).toThrow(
        /must differ/,
      );
    expect(() => load({ LEVYRAIL_WEB_FORWARD_SECRET: FORWARD })).not.toThrow();
  });

  it("stops the start-up on a typo, a missing, short or reused secret, as an AuthConfigError", () => {
    const cases: [Record<string, string>, RegExp][] = [
      [{ LEVYRAIL_CLIENT_ADDRESS_SOURCE: "Chain" }, /LEVYRAIL_CLIENT_ADDRESS_SOURCE/],
      [{ LEVYRAIL_CLIENT_ADDRESS_SOURCE: "forwarder" }, /LEVYRAIL_WEB_FORWARD_SECRET/],
      [{ LEVYRAIL_WEB_FORWARD_SECRET: "short" }, /LEVYRAIL_WEB_FORWARD_SECRET/],
      [{ LEVYRAIL_WEB_FORWARD_SECRET: `${FORWARD}\n` }, /LEVYRAIL_WEB_FORWARD_SECRET/],
      [{ LEVYRAIL_WEB_FORWARD_SECRET: SESSION }, /LEVYRAIL_WEB_FORWARD_SECRET/],
      [{ LEVYRAIL_WEB_FORWARD_SECRET: IP_KEY }, /LEVYRAIL_WEB_FORWARD_SECRET/],
    ];
    for (const [extra, message] of cases) {
      let thrown: unknown;
      try {
        load(extra);
      } catch (e) {
        thrown = e;
      }
      expect(thrown, JSON.stringify(Object.keys(extra))).toBeInstanceOf(AuthConfigError);
      expect(String(thrown)).toMatch(message);
      const secret = extra.LEVYRAIL_WEB_FORWARD_SECRET;
      if (secret !== undefined) expect(String(thrown)).not.toContain(secret.trim());
      expect(String(thrown)).not.toMatch(/canary/);
    }
  });
});
