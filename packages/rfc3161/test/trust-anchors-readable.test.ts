// `trustAnchorsReadable`: a caller's set-up check (ADR-035 §3.3): every PEM block of
// `LEVYRAIL_TSA_TRUST` is a certificate the check reads, and there is at least one. It is the same
// parse as an answer's anchors, so a set it accepts is one that can anchor, and one it refuses would
// make every answer `untrusted_tsa`, each a paid attempt.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { trustAnchorsReadable } from "../src/index.js";

const dir = join(import.meta.dirname, "vectors");
const CA = readFileSync(join(dir, "ca.crt"), "utf8");
const OTHER = readFileSync(join(dir, "attacker.crt"), "utf8");
const block = (body: string) => `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
const garbage = block("AAAA");

describe("trustAnchorsReadable", () => {
  it("accepts one certificate and a bundle of several", () => {
    expect(trustAnchorsReadable(CA)).toBe(true);
    expect(trustAnchorsReadable(CA + OTHER)).toBe(true);
    expect(trustAnchorsReadable(`${CA}\n\n${OTHER}`)).toBe(true);
  });

  it("accepts CRLF line ends and text around the blocks", () => {
    expect(trustAnchorsReadable(CA.replace(/\n/g, "\r\n"))).toBe(true);
    expect(trustAnchorsReadable(`issuing CA of the authority\n${CA}# end\n`)).toBe(true);
  });

  it("refuses an empty set and text that holds no certificate block", () => {
    expect(trustAnchorsReadable("")).toBe(false);
    expect(trustAnchorsReadable("   \n")).toBe(false);
    expect(trustAnchorsReadable("not a pem")).toBe(false);
    expect(trustAnchorsReadable("-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n")).toBe(false); // prettier-ignore
  });

  it("refuses a set with one block that is not a certificate, wherever it stands", () => {
    expect(trustAnchorsReadable(garbage)).toBe(false);
    expect(trustAnchorsReadable(CA + garbage)).toBe(false);
    expect(trustAnchorsReadable(garbage + CA)).toBe(false);
    expect(trustAnchorsReadable(CA + garbage + OTHER)).toBe(false);
  });

  it("refuses a block that is a certificate cut short, or with a byte changed in its length", () => {
    const body = CA.split("\n")
      .filter((l) => l !== "" && !l.startsWith("-----"))
      .join("");
    expect(trustAnchorsReadable(block(body.slice(0, body.length - 16)))).toBe(false);
    expect(trustAnchorsReadable(block(`${body.slice(0, 4)}A${body.slice(5)}`))).toBe(false);
  });

  it("is the same parse as the check's: a set it accepts anchors an answer", () => {
    // the check's own loader ignores a block it cannot read and anchors with the rest; the set-up
    // check is stricter on purpose, so a set with a bad block is refused before any paid attempt
    expect(trustAnchorsReadable(CA + garbage)).toBe(false);
  });
});
