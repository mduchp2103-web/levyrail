// The configuration in process (the start-up of test 6 runs the real process in stdio.test.ts).
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/index.js";

const KEY = `lr_test_agent001_${"k".repeat(42)}A`;

describe("loadConfig", () => {
  it("takes an https address, or http to this computer, and an agent key", () => {
    expect(
      loadConfig({ LEVYRAIL_API_URL: "https://api.levyrail.com/", LEVYRAIL_API_KEY: KEY }),
    ).toBeTruthy();
    expect(
      loadConfig({ LEVYRAIL_API_URL: "http://127.0.0.1:4010", LEVYRAIL_API_KEY: KEY }),
    ).toBeTruthy();
  });

  it.each([
    [{ LEVYRAIL_API_KEY: KEY }],
    [{ LEVYRAIL_API_URL: "", LEVYRAIL_API_KEY: KEY }],
    [{ LEVYRAIL_API_URL: "https://api.levyrail.com" }],
    [{ LEVYRAIL_API_URL: "https://api.levyrail.com", LEVYRAIL_API_KEY: `${KEY} x` }],
    [{ LEVYRAIL_API_URL: "http://example.com", LEVYRAIL_API_KEY: KEY }],
    [{ LEVYRAIL_API_URL: "https://u:p@api.levyrail.com", LEVYRAIL_API_KEY: KEY }],
    [{ LEVYRAIL_API_URL: "not a url", LEVYRAIL_API_KEY: KEY }],
  ])("refuses %j with a ConfigError that has no key in it", (env) => {
    let error: unknown;
    try {
      loadConfig(env);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const text = `${String(error)} ${JSON.stringify(error)} ${String((error as Error).stack)}`;
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("u:p@");
  });
});
