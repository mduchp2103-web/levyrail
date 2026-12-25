// `trustAnchorsReadable`: the worker's set-up check of LEVYRAIL_TSA_TRUST_ANCHORS (ADR-035 §3.3). An
// anchor set the check cannot read would make every answer `untrusted_tsa`, each a paid attempt.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { trustAnchorsReadable } from "../src/index.js";

const dir = join(import.meta.dirname, "vectors");
const CA = readFileSync(join(dir, "ca.crt"), "utf8");
const OTHER = readFileSync(join(dir, "other-ca.crt"), "utf8");
const body = (pem: string) =>
  pem.replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s+/g, "");

describe("trustAnchorsReadable (ADR-035 §3.3)", () => {
  it("is true for one certificate and for several, with text around them", () => {
    expect(trustAnchorsReadable(CA)).toBe(true);
    expect(trustAnchorsReadable(`# roots\n${CA}\n${OTHER}`)).toBe(true);
  });

  it("is false for no certificate block at all", () => {
    expect(trustAnchorsReadable("")).toBe(false);
    expect(trustAnchorsReadable("not a certificate")).toBe(false);
    expect(trustAnchorsReadable("-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----")).toBe(false); // prettier-ignore
  });

  it("is false when any one block is not a readable certificate, also beside a good one", () => {
    const cut = `-----BEGIN CERTIFICATE-----\n${body(CA).slice(0, 200)}\n-----END CERTIFICATE-----`;
    const junk = "-----BEGIN CERTIFICATE-----\nAAAAAAAA\n-----END CERTIFICATE-----";
    expect(trustAnchorsReadable(cut)).toBe(false);
    expect(trustAnchorsReadable(junk)).toBe(false);
    expect(trustAnchorsReadable(`${CA}\n${junk}`)).toBe(false);
    expect(trustAnchorsReadable(`${junk}\n${CA}`)).toBe(false);
  });

  it("is false beside a good certificate for a block the pattern would skip: not base64, cut off, empty", () => {
    const notBase64 = "-----BEGIN CERTIFICATE-----\n!!bad!!\n-----END CERTIFICATE-----";
    const noEnd = `-----BEGIN CERTIFICATE-----\n${body(OTHER).slice(0, 120)}`;
    const empty = "-----BEGIN CERTIFICATE----------END CERTIFICATE-----";
    const stray = "-----END CERTIFICATE-----";
    for (const bad of [notBase64, noEnd, empty, stray]) {
      expect(trustAnchorsReadable(`${CA}\n${bad}`)).toBe(false);
      expect(trustAnchorsReadable(`${bad}\n${CA}`)).toBe(false);
    }
  });
});
