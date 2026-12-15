// ADR-018a §2.2: `LEVYRAIL_RECEIPT_ISSUER` is the API's public origin. Unset: null (the keys route
// answers 503). Set and wrong: the start is refused, the message names the variable only.
import { describe, expect, it } from "vitest";
import { ApiConfigError, loadApiConfig } from "../src/main.js";

const good = {
  LEVYRAIL_ENV: "production",
  DATABASE_URL: "postgres://runtime:pw-canary-77@127.0.0.1:1/none",
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
};

describe("LEVYRAIL_RECEIPT_ISSUER", () => {
  it("unset or empty: null", () => {
    expect(loadApiConfig(good).receiptIssuer).toBeNull();
    expect(loadApiConfig({ ...good, LEVYRAIL_RECEIPT_ISSUER: "" }).receiptIssuer).toBeNull();
  });

  it("an https origin, with or without a port, and the development origins, load as given", () => {
    for (const v of ["https://api.levyrail.com", "https://levyrail-api.example:8443"])
      expect(loadApiConfig({ ...good, LEVYRAIL_RECEIPT_ISSUER: v }).receiptIssuer).toBe(v);
    const dev = { ...good, LEVYRAIL_ENV: "development" };
    for (const v of ["http://localhost:8080", "http://127.0.0.1"])
      expect(loadApiConfig({ ...dev, LEVYRAIL_RECEIPT_ISSUER: v }).receiptIssuer).toBe(v);
  });

  it("a development origin is refused outside development", () => {
    for (const v of ["http://localhost:8080", "http://127.0.0.1"]) {
      expect(() => loadApiConfig({ ...good, LEVYRAIL_RECEIPT_ISSUER: v }), v).toThrow(
        /LEVYRAIL_RECEIPT_ISSUER/,
      );
    }
  });

  it("anything else refuses the start and names the variable, never the value", () => {
    for (const v of [
      "http://api.levyrail.com",
      "https://api.levyrail.com/",
      "https://api.levyrail.com/v1",
      "https://API.levyrail.com",
      "https://user:pw-canary-9@api.levyrail.com",
      "api.levyrail.com",
      " https://api.levyrail.com",
    ]) {
      let message = "";
      try {
        loadApiConfig({ ...good, LEVYRAIL_RECEIPT_ISSUER: v });
      } catch (e) {
        expect(e).toBeInstanceOf(ApiConfigError);
        message = (e as Error).message;
      }
      expect(message, v).toContain("LEVYRAIL_RECEIPT_ISSUER");
      expect(message, v).not.toContain("pw-canary-9");
    }
  });
});
