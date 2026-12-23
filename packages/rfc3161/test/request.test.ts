import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as asn1js from "asn1js";
import { describe, expect, it } from "vitest";
import { TSA_REJECT_REASONS, buildTimestampRequest, rootImprint } from "../src/index.js";

const ROOT = Uint8Array.from({ length: 32 }, (_, i) => i);
const NONCE = Uint8Array.from([0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
const POLICY = "1.3.6.1.4.1.99999.1";
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** The DER of one member, to read it as a SEQUENCE of its own. */
function inner(parts: asn1js.BaseBlock[], index: number): Uint8Array {
  const part = parts[index];
  if (part === undefined) throw new Error(`no member ${index}`);
  return new Uint8Array(part.toBER(false));
}

/** The members of the outer SEQUENCE of a DER value, read by asn1js; fails on trailing bytes. */
function members(der: Uint8Array): asn1js.BaseBlock[] {
  const parsed = asn1js.fromBER(der.slice().buffer);
  expect(parsed.offset).toBe(der.length);
  if (!(parsed.result instanceof asn1js.Sequence)) throw new Error("not a SEQUENCE");
  return parsed.result.valueBlock.value;
}

// SHA-256 of the 32 bytes 00..1f, computed with Python's hashlib and read back by `openssl ts -query
// -text` ("Message data") from these very requests: neither is this module's own code.
const IMPRINT = "630dcd2966c4336691125448bbb25b4ff412a49c732db2c8abc1b8581bd710dd";
const GOLDEN_NO_POLICY =
  "30440201013031300d060960864801650304020105000420" + IMPRINT + "0209008899aabbccddeeff0101ff";
const GOLDEN_POLICY =
  "304f0201013031300d060960864801650304020105000420" +
  IMPRINT +
  "06092b06010401868d1f010209008899aabbccddeeff0101ff";

describe("buildTimestampRequest (ADR-035 §3.1, §3.2)", () => {
  it("is the DER of version 1, the imprint of the root, the nonce and certReq TRUE", () => {
    expect(hex(buildTimestampRequest({ root: ROOT, nonce: NONCE }))).toBe(GOLDEN_NO_POLICY);
  });

  it("puts reqPolicy between the imprint and the nonce, only when it is given", () => {
    expect(hex(buildTimestampRequest({ root: ROOT, nonce: NONCE, policyOid: POLICY }))).toBe(
      GOLDEN_POLICY,
    );
  });

  it("stamps the SHA-256 of the 32 raw bytes, never the root itself", () => {
    expect(hex(rootImprint(ROOT))).toBe(IMPRINT);
    expect(hex(rootImprint(ROOT))).toBe(createHash("sha256").update(ROOT).digest("hex"));
    expect(GOLDEN_NO_POLICY).not.toContain(hex(ROOT));
  });

  it("decodes with an independent ASN.1 reader to exactly the fields of §3.2", () => {
    const der = buildTimestampRequest({ root: ROOT, nonce: NONCE, policyOid: POLICY });
    const fields = members(der); // fails on trailing bytes
    expect(fields).toHaveLength(5); // version, imprint, policy, nonce, certReq: no extensions
    expect((fields[0] as asn1js.Integer).valueBlock.valueDec).toBe(1);
    const imprint = members(inner(fields, 1));
    const algorithm = members(inner(imprint, 0));
    expect((algorithm[0] as asn1js.ObjectIdentifier).valueBlock.toString()).toBe(
      "2.16.840.1.101.3.4.2.1",
    );
    expect(hex(new Uint8Array((imprint[1] as asn1js.OctetString).valueBlock.valueHexView))).toBe(
      IMPRINT,
    );
    expect((fields[2] as asn1js.ObjectIdentifier).valueBlock.toString()).toBe(POLICY);
    expect((fields[4] as asn1js.Boolean).valueBlock.value).toBe(true);
  });

  it("encodes the nonce as a non-negative minimal INTEGER, whatever its bytes", () => {
    // the DER content bytes of the nonce member (the one before certReq), read by the ASN.1 reader
    const nonceContent = (bytes: number[]): string => {
      const der = buildTimestampRequest({ root: ROOT, nonce: Uint8Array.from(bytes) });
      const fields = members(der);
      const nonce = fields[fields.length - 2] as asn1js.Integer;
      return hex(new Uint8Array(nonce.valueBlock.valueHexView));
    };
    // top bit set: a leading 00 keeps it positive (8 bytes + 1)
    expect(nonceContent([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])).toBe(
      "00ffffffffffffffff",
    );
    expect(nonceContent([0x80, 0, 0, 0, 0, 0, 0, 0])).toBe("008000000000000000");
    // top bit clear: no padding; leading zero bytes are removed (DER minimal length)
    expect(nonceContent([0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])).toBe("7fffffffffffffff");
    expect(nonceContent([0, 0, 0, 0, 0, 0, 0, 1])).toBe("01");
    expect(nonceContent([0, 0, 0, 0, 0, 0, 0x80, 0])).toBe("008000");
    expect(nonceContent([0, 0, 0, 0, 0, 0, 0, 0])).toBe("00");
  });

  it("refuses a root or a nonce of the wrong length and a policy that is no OID, saying only what is wrong", () => {
    const thrown = (input: Parameters<typeof buildTimestampRequest>[0]): unknown => {
      try {
        buildTimestampRequest(input);
      } catch (error) {
        return error;
      }
      return undefined;
    };
    const message = (error: unknown): string => (error instanceof RangeError ? error.message : "");
    // the messages are fixed strings: the bytes and the policy are never in them
    const root31 = Uint8Array.from({ length: 31 }, () => 0x5a);
    expect(thrown({ root: root31, nonce: NONCE })).toBeInstanceOf(RangeError);
    expect(message(thrown({ root: root31, nonce: NONCE }))).toBe("root must be exactly 32 bytes");
    expect(message(thrown({ root: new Uint8Array(33), nonce: NONCE }))).toBe(
      "root must be exactly 32 bytes",
    );
    expect(() => rootImprint(new Uint8Array(0))).toThrow("root must be exactly 32 bytes");
    for (const length of [0, 7, 9]) {
      expect(message(thrown({ root: ROOT, nonce: new Uint8Array(length).fill(0x5a) }))).toBe(
        "nonce must be exactly 8 bytes",
      );
    }
    const bad = [
      "",
      "1",
      "1.2.x",
      "1.2.3.",
      "3.1.2",
      "1.40.1", // no encoding: under roots 0 and 1 the second arc is at most 39
      "0.999.1",
      "1.2.4294967295", // an arc over 9 digits is refused
      "http://tsa.example/policy",
    ];
    for (const policyOid of bad) {
      const error = thrown({ root: ROOT, nonce: NONCE, policyOid });
      expect(message(error)).toBe("policyOid must be a dotted object identifier");
    }
  });

  it("accepts the shortest and the widest encodable policy OIDs", () => {
    for (const policyOid of ["0.0", "1.39", "2.999.1", "1.3.6.1.4.1.99999.1"]) {
      const der = buildTimestampRequest({ root: ROOT, nonce: NONCE, policyOid });
      const fields = members(der); // one well-formed OID, never an empty one
      const oid = fields[2];
      expect(oid).toBeInstanceOf(asn1js.ObjectIdentifier);
      expect((oid as asn1js.ObjectIdentifier).valueBlock.toString()).toBe(policyOid);
    }
  });

  it("does not depend on the caller's buffers after it returns", () => {
    const root = ROOT.slice();
    const der = buildTimestampRequest({ root, nonce: NONCE });
    root.fill(0xff);
    expect(hex(der)).toBe(GOLDEN_NO_POLICY);
  });
});

const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;

describe.skipIf(!hasOpenssl)("against OpenSSL's own reader", () => {
  it("`openssl ts -query` parses both forms and reads back our fields", () => {
    const dir = mkdtempSync(join(tmpdir(), "rfc3161-"));
    try {
      const read = (der: Uint8Array): string => {
        const file = join(dir, "q.tsq");
        writeFileSync(file, der);
        return execFileSync("openssl", ["ts", "-query", "-in", file, "-text"], {
          encoding: "utf8",
        });
      };
      const plain = read(buildTimestampRequest({ root: ROOT, nonce: NONCE }));
      expect(plain).toContain("Version: 1");
      expect(plain).toContain("Hash Algorithm: sha256");
      // "Message data" is printed as `0000 - 63 0d ... -   ascii`: keep the hex columns only
      const dump = plain
        .split("\n")
        .filter((line) => /^\s+[0-9a-f]{4} - /.test(line))
        .map((line) =>
          line.slice(line.indexOf(" - ") + 3, line.length - 19).replace(/[^0-9a-f]/g, ""),
        )
        .join("");
      expect(dump).toBe(IMPRINT);
      expect(plain).toContain("Policy OID: unspecified");
      expect(plain).toContain("Nonce: 0x8899AABBCCDDEEFF");
      expect(plain).toContain("Certificate required: yes");
      const withPolicy = read(
        buildTimestampRequest({ root: ROOT, nonce: NONCE, policyOid: POLICY }),
      );
      expect(withPolicy).toContain(`Policy OID: ${POLICY}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the closed reasons of §3.3", () => {
  it("are the fourteen of the ADR, in the order of the checks, each once", () => {
    expect([...TSA_REJECT_REASONS]).toEqual([
      "tsa_refused",
      "malformed_token",
      "imprint_mismatch",
      "nonce_mismatch",
      "policy_mismatch",
      "time_out_of_range",
      "no_signed_attributes",
      "bad_content_type",
      "weak_digest",
      "digest_mismatch",
      "signer_cert_mismatch",
      "bad_signature",
      "bad_eku",
      "untrusted_tsa",
    ]);
    expect(new Set(TSA_REJECT_REASONS).size).toBe(TSA_REJECT_REASONS.length);
  });
});
