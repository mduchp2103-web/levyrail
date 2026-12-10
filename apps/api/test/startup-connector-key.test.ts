// Issue #870: a malformed LEVYRAIL_CONNECTOR_SECRET_KEY stops the API's start-up, and the line it
// prints must name the variable and the rule, never the value, instead of "details withheld".
import { ConnectorKeyError, connectorKeyFromEnv } from "@levyrail/db";
import { expect, it } from "vitest";
import { startupDiagnostic } from "../src/main.js";

const thrownBy = (env: Record<string, string>): unknown => {
  try {
    connectorKeyFromEnv(env);
  } catch (e) {
    return e;
  }
  return undefined;
};

it("a malformed connector key is named in the start-up line, without any part of its value", () => {
  for (const value of [
    // What a host's "generate" button gives: long and random, but not 32 bytes of base64.
    "canaryQx7Lm2Vt9Rz4Kp8Wn3Yb6Hd1Js5Fg0Ac",
    // Base64, but of 16 bytes.
    Buffer.alloc(16, 0x63).toString("base64"),
    // 32 bytes, base64url instead of base64.
    Buffer.alloc(32, 0xfb).toString("base64url"),
    "canary with spaces",
  ]) {
    const e = thrownBy({ LEVYRAIL_CONNECTOR_SECRET_KEY: value });
    expect(e, value).toBeInstanceOf(ConnectorKeyError);
    const line = startupDiagnostic(e);
    expect(line).toBe(
      "ConnectorKeyError: LEVYRAIL_CONNECTOR_SECRET_KEY must be 32 bytes, base64-encoded",
    );
    expect(line).not.toContain(value);
    expect(line).not.toMatch(/canary/);
  }
});

it("a malformed key id is named the same way", () => {
  const e = thrownBy({
    LEVYRAIL_CONNECTOR_SECRET_KEY: Buffer.alloc(32, 7).toString("base64"),
    LEVYRAIL_CONNECTOR_SECRET_KEY_ID: "Canary Id!",
  });
  expect(e).toBeInstanceOf(ConnectorKeyError);
  const line = startupDiagnostic(e);
  expect(line).toContain("LEVYRAIL_CONNECTOR_SECRET_KEY_ID");
  expect(line).not.toMatch(/canary/i);
});

it("a well-formed key, or none, raises nothing", () => {
  expect(thrownBy({})).toBeUndefined();
  expect(thrownBy({ LEVYRAIL_CONNECTOR_SECRET_KEY: "" })).toBeUndefined();
  expect(
    thrownBy({ LEVYRAIL_CONNECTOR_SECRET_KEY: Buffer.alloc(32, 7).toString("base64") }),
  ).toBeUndefined();
});
