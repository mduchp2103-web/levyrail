// The webhook endpoint routes need LEVYRAIL_PII_KEK (ADR-028 §2.5). Unset: the routes are absent and
// start-up prints nothing (an optional feature). Set but not usable: one fixed line, never the value.
// Usable: the routes exist.
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/main.js";

const env = {
  LEVYRAIL_ENV: "development",
  DATABASE_URL: "postgres://runtime:pw-canary-77@127.0.0.1:1/none",
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
  PORT: "0",
};

afterEach(() => {
  vi.restoreAllMocks();
});

const run = async (extra: Record<string, string>) => {
  const printed: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    printed.push(a.map(String).join(" "));
  });
  const api = await main({ ...env, ...extra });
  await api.close();
  return printed;
};

describe("main() and LEVYRAIL_PII_KEK", () => {
  it("unset: nothing is printed", async () => {
    expect(await run({})).toEqual([]);
  });

  it("set but not usable: one fixed line, without any part of the value", async () => {
    const bad = "canary-not-32-bytes-Qx7Lm2Vt9Rz4";
    const printed = await run({ LEVYRAIL_PII_KEK: bad });
    expect(printed).toEqual(["api webhook endpoints: off (LEVYRAIL_PII_KEK is not usable)"]);
    expect(printed.join("\n")).not.toContain(bad);
  });

  it("usable: nothing is printed", async () => {
    expect(await run({ LEVYRAIL_PII_KEK: Buffer.alloc(32, 0x21).toString("base64") })).toEqual([]);
  });
});
