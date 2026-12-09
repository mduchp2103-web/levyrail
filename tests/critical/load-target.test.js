// The load script's target guard (#996): loopback by default, staging only by an explicit switch
// and its exact origin, never anything else (production has no switch).
import { describe, expect, it } from "vitest";
import { STAGING_ORIGIN, loadOrigin } from "../load/target.js";

describe("load test target", () => {
  it("defaults to a loopback origin with an explicit port", () => {
    expect(loadOrigin({ LEVYRAIL_BASE_URL: "http://127.0.0.1:8080" })).toBe(
      "http://127.0.0.1:8080",
    );
    expect(loadOrigin({ LOAD_TARGET: "local", LEVYRAIL_BASE_URL: "http://127.0.0.1:1" })).toBe(
      "http://127.0.0.1:1",
    );
  });

  it.each([
    "",
    "http://localhost:8080",
    "http://127.0.0.1",
    "http://127.0.0.1:0",
    "http://127.0.0.1:8080/",
    "https://127.0.0.1:8080",
    STAGING_ORIGIN,
  ])("local refuses %j", (base) => {
    expect(() => loadOrigin({ LEVYRAIL_BASE_URL: base })).toThrow(/loopback/);
  });

  it("staging accepts exactly the staging API", () => {
    expect(loadOrigin({ LOAD_TARGET: "staging", LEVYRAIL_BASE_URL: STAGING_ORIGIN })).toBe(
      "https://levyrail-api.onrender.com",
    );
  });

  it.each([
    "https://api.levyrail.com",
    "https://levyrail-api.onrender.com/",
    "https://levyrail-api.onrender.com.evil.example",
    "http://levyrail-api.onrender.com",
    "https://LEVYRAIL-API.onrender.com",
    "http://127.0.0.1:8080",
    "",
  ])("staging refuses %j", (base) => {
    expect(() => loadOrigin({ LOAD_TARGET: "staging", LEVYRAIL_BASE_URL: base })).toThrow(
      /accepts only/,
    );
  });

  it.each(["production", "prod", "STAGING", ""])("an unknown LOAD_TARGET %j is refused", (t) => {
    expect(() => loadOrigin({ LOAD_TARGET: t, LEVYRAIL_BASE_URL: STAGING_ORIGIN })).toThrow(
      /LOAD_TARGET/,
    );
  });
});
