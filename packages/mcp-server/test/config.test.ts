// The server is configured from environment variables only (CLAUDE.md rule 16), and a bad value
// stops it at start-up with a message that never contains the key.
import { describe, expect, it } from "vitest";
import { ConfigError, readConfig } from "../src/config.js";

const KEY = "lr_test_abcd1234_" + "A".repeat(43);

describe("the configuration", () => {
  it("is the key, and the base URL when given", () => {
    expect(readConfig({ LEVYRAIL_API_KEY: KEY })).toEqual({ apiKey: KEY });
    expect(
      readConfig({ LEVYRAIL_API_KEY: KEY, LEVYRAIL_BASE_URL: "http://localhost:8080" }),
    ).toEqual({
      apiKey: KEY,
      baseUrl: "http://localhost:8080",
    });
    expect(
      readConfig({ LEVYRAIL_API_KEY: KEY, LEVYRAIL_BASE_URL: "https://api.example.test/" }),
    ).toEqual({
      apiKey: KEY,
      baseUrl: "https://api.example.test/",
    });
    // an empty base URL is the same as none
    expect(readConfig({ LEVYRAIL_API_KEY: KEY, LEVYRAIL_BASE_URL: "" })).toEqual({ apiKey: KEY });
  });

  it("needs a key, and a key that is a token: printable, no space, no line break", () => {
    for (const apiKey of [undefined, "", " ", "lr key", "lr\nkey", `${KEY} `, "lr_é"]) {
      const env = apiKey === undefined ? {} : { LEVYRAIL_API_KEY: apiKey };
      expect(() => readConfig(env), JSON.stringify(apiKey)).toThrow(ConfigError);
    }
  });

  it("never puts a value in the message", () => {
    for (const env of [
      { LEVYRAIL_API_KEY: "secret value" },
      { LEVYRAIL_API_KEY: "secret", LEVYRAIL_BASE_URL: "ftp://secret@host" },
    ]) {
      try {
        readConfig(env);
        expect.unreachable();
      } catch (e) {
        expect(String(e)).not.toContain("secret");
      }
    }
  });

  it("takes only an http or https URL without credentials as the base URL", () => {
    for (const baseUrl of [
      "file:///etc/passwd",
      "ftp://host",
      "localhost:8080",
      "not a url",
      "https://user:pw@host",
      "https://user@host",
      "https://:pw@host",
      "https://host?x=1",
      "https://host#f",
    ])
      expect(
        () => readConfig({ LEVYRAIL_API_KEY: KEY, LEVYRAIL_BASE_URL: baseUrl }),
        baseUrl,
      ).toThrow(ConfigError);
  });
});
