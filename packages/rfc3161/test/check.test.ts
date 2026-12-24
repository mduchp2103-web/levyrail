import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as asn1js from "asn1js";
import * as pkijs from "pkijs";
import { describe, expect, it } from "vitest";
import { loadCertificate, usableSigner } from "../src/chain.js";
import { checkTimestampResponse, type CheckTimestampExpectation } from "../src/check.js";
import { subjectText } from "../src/name.js";
import { hasTimeStampingUsage } from "../src/signature.js";

// The vectors come from `test/vectors/generate.sh`: answers of throw-away OpenSSL time stamping units
// (public data, no legal value) to ONE request built by this package. The red cases below are derived
// from them by changing one thing in the tree and re-encoding it (checks 1–6 pass, so the check under test is reached).
const dir = join(import.meta.dirname, "vectors");
const vectors = JSON.parse(readFileSync(join(dir, "vectors.json"), "utf8")) as Record<
  string,
  string
>;
const read = (name: string): Uint8Array => new Uint8Array(readFileSync(join(dir, name)));
const pem = (name: string): string => readFileSync(join(dir, name), "utf8");
const GEN = new Date(vectors["gen_time"] ?? "");
const bytes = (hex: string | undefined): Uint8Array =>
  Uint8Array.from(Buffer.from(hex ?? "", "hex"));
const GRANTED = read("granted.tsr");

const GOOD: CheckTimestampExpectation = {
  root: bytes(vectors["root_hex"]),
  nonce: bytes(vectors["nonce_hex"]),
  policyOid: vectors["policy_oid"] ?? "",
  builtAt: new Date(GEN.getTime() - 300_000),
  now: GEN,
  trustAnchorsPem: pem("ca.crt"),
};

const outcome = async (
  response: Uint8Array,
  expect: Partial<CheckTimestampExpectation> = {},
): Promise<string> => {
  const result = await checkTimestampResponse(response, { ...GOOD, ...expect });
  return result.ok ? "ok" : result.reason;
};

// ---- helpers to change one thing in the granted answer ----
const OID = {
  contentType: "1.2.840.113549.1.9.3",
  messageDigest: "1.2.840.113549.1.9.4",
  signingCertificate: "1.2.840.113549.1.9.16.2.12",
  signingCertificateV2: "1.2.840.113549.1.9.16.2.47",
};
interface Parts {
  outer: asn1js.Sequence;
  signedData: asn1js.Sequence;
  signerInfo: asn1js.Sequence;
  /** Index in `signerInfo` of each member: version, sid, digestAlgorithm, signedAttrs, signatureAlgorithm, signature. */
  attributes: () => asn1js.BaseBlock[];
}

function constructed(block: asn1js.BaseBlock | undefined): asn1js.Constructed {
  if (!(block instanceof asn1js.Constructed)) throw new Error("not a constructed block");
  return block;
}
const member = (block: asn1js.BaseBlock | undefined, index: number): asn1js.BaseBlock => {
  const found = constructed(block).valueBlock.value[index];
  if (found === undefined) throw new Error(`no member ${index}`);
  return found;
};

/** asn1js keeps the long form of a length it read; DER wants the shortest form of the new length. */
function shortenLengths(block: asn1js.BaseBlock): void {
  block.lenBlock.longFormUsed = false;
  if (block instanceof asn1js.Constructed)
    for (const child of block.valueBlock.value) shortenLengths(child);
}

function sequence(block: asn1js.BaseBlock): asn1js.Sequence {
  if (!(block instanceof asn1js.Sequence)) throw new Error("not a SEQUENCE");
  return block;
}

function tamper(source: Uint8Array, change: (parts: Parts) => void): Uint8Array {
  const outer = asn1js.fromDER(source.slice().buffer).result;
  const signedData = constructed(member(member(member(outer, 1), 1), 0));
  const signerInfo = constructed(member(member(signedData, 4), 0));
  change({
    outer: sequence(outer),
    signedData: sequence(signedData),
    signerInfo: sequence(signerInfo),
    attributes: () => constructed(member(signerInfo, 3)).valueBlock.value,
  });
  shortenLengths(outer);
  return new Uint8Array(outer.toBER(false));
}

/** The attribute with this type inside the signed attributes. */
function attribute(parts: Parts, type: string): asn1js.Sequence {
  const found = parts.attributes().find((entry) => member(entry, 0).toString().includes(type));
  if (found === undefined) throw new Error(`no attribute ${type}`);
  return sequence(found);
}
const attributeValue = (parts: Parts, type: string): asn1js.BaseBlock =>
  member(member(attribute(parts, type), 1), 0);

/** The OCTET STRING at `parent[index]` with one bit of one byte changed (the block is replaced, so it re-encodes). */
function flip(parent: asn1js.BaseBlock, index: number, position: number): void {
  const block = member(parent, index);
  if (!(block instanceof asn1js.OctetString)) throw new Error("not an OCTET STRING");
  const copy = Uint8Array.from(block.valueBlock.valueHexView);
  copy[position] = (copy[position] ?? 0) ^ 0x01;
  constructed(parent).valueBlock.value[index] = new asn1js.OctetString({ valueHex: copy.buffer });
}

const OTHER_ROOT = pem("other-ca.crt");

describe("checkTimestampResponse: answers of throw-away OpenSSL authorities (ADR-035 §3.3 1–8)", () => {
  it.each([
    ["ECDSA P-256 with SHA-256", "granted.tsr"],
    ["a signingCertificate attribute with issuerSerial", "granted-ess-chain.tsr"],
    ["ECDSA with SHA-384", "tsa-sha384.tsr"],
    ["an RSA-2048 key", "rsa.tsr"],
    ["a v1 ESSCertID (SHA-1 hash of the certificate, RFC 3161 §2.4.1)", "tsa-ess1.tsr"],
  ])(
    "accepts %s, and hands over the token as sent, genTime and the TSA name",
    async (_name, file) => {
      const answer = read(file);
      const result = await checkTimestampResponse(answer, GOOD);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // each unit answered a moment after the first one that fixed `gen_time`
      expect(Math.abs(result.genTime.getTime() - GEN.getTime())).toBeLessThan(10_000);
      expect(
        Buffer.from(result.token).equals(
          Buffer.from(answer.subarray(answer.length - result.token.length)),
        ),
      ).toBe(true);
      expect(result.token.length).toBeLessThanOrEqual(16 * 1024);
      expect(result.tsa).toMatch(/^[ -~]{1,256}$/);
      expect(result.tsa).toContain("Test");
    },
  );

  it("chains through an intermediate CA to the root, or to the intermediate alone, not to another root", async () => {
    const answer = read("via-intermediate.tsr");
    expect(await outcome(answer)).toBe("ok");
    expect(await outcome(answer, { trustAnchorsPem: pem("int.crt") })).toBe("ok");
    expect(await outcome(answer, { trustAnchorsPem: OTHER_ROOT })).toBe("untrusted_tsa");
  });

  it("refuses an authority that is not among the anchors, or no anchor at all (untrusted_tsa)", async () => {
    expect(await outcome(GRANTED, { trustAnchorsPem: OTHER_ROOT })).toBe("untrusted_tsa");
    expect(await outcome(GRANTED, { trustAnchorsPem: "" })).toBe("untrusted_tsa");
    expect(await outcome(GRANTED, { trustAnchorsPem: "not a certificate" })).toBe("untrusted_tsa");
    expect(
      await outcome(GRANTED, {
        trustAnchorsPem: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
      }),
    ).toBe("untrusted_tsa");
    // a block that is not a certificate is ignored, the real anchor still counts
    expect(await outcome(GRANTED, { trustAnchorsPem: `junk\n${pem("ca.crt")}` })).toBe("ok");
    // the anchors are authorities (a root or an issuing CA): the unit's own certificate alone is not one
    expect(await outcome(GRANTED, { trustAnchorsPem: pem("tsa.crt") })).toBe("untrusted_tsa");
  });

  it("refuses a unit whose certificate had expired, or was not yet valid, at genTime (untrusted_tsa)", async () => {
    expect(await outcome(read("expired.tsr"))).toBe("untrusted_tsa");
    expect(await outcome(read("notyet.tsr"))).toBe("untrusted_tsa");
  });

  it("refuses a signature digest of SHA-1 (weak_digest)", async () => {
    expect(await outcome(read("tsa-sha1.tsr"))).toBe("weak_digest");
  });

  it("gives the status of a refusal and never reaches the signature of a malformed answer", async () => {
    const result = await checkTimestampResponse(
      Uint8Array.from([0x30, 0x03, 0x18, 0x01, 0x41]),
      GOOD,
    );
    expect(result).toEqual({ ok: false, reason: "malformed_token" });
    expect(await outcome(GRANTED, { nonce: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]) })).toBe(
      "nonce_mismatch",
    );
    expect(await outcome(GRANTED, { policyOid: vectors["other_policy_oid"] ?? "" })).toBe(
      "policy_mismatch",
    );
    expect(await outcome(GRANTED, { now: new Date(GEN.getTime() + 11 * 60_000) })).toBe(
      "time_out_of_range",
    );
  });
});

describe("one reason per check of 7 and 8, each with the check before it passing (ADR-035 §3.3 7)", () => {
  it("7.1 no signed attributes", async () => {
    const answer = tamper(GRANTED, ({ signerInfo }) => {
      signerInfo.valueBlock.value.splice(3, 1);
    });
    expect(await outcome(answer)).toBe("no_signed_attributes");
  });

  it("7.2 content-type attribute that is not id-ct-TSTInfo, repeated, or not a single value", async () => {
    const other = tamper(GRANTED, (parts) => {
      constructed(member(attribute(parts, OID.contentType), 1)).valueBlock.value[0] =
        new asn1js.ObjectIdentifier({ value: "1.2.840.113549.1.7.1" });
    });
    expect(await outcome(other)).toBe("bad_content_type");
    const twice = tamper(GRANTED, (parts) => {
      parts.attributes().push(attribute(parts, OID.contentType));
    });
    expect(await outcome(twice)).toBe("bad_content_type");
    const many = tamper(GRANTED, (parts) => {
      constructed(member(attribute(parts, OID.contentType), 1)).valueBlock.value.push(
        new asn1js.ObjectIdentifier({ value: "1.2.840.113549.1.9.16.1.4" }),
      );
    });
    expect(await outcome(many)).toBe("bad_content_type");
  });

  it.each([
    ["SHA-1", "1.3.14.3.2.26"],
    ["MD5", "1.2.840.113549.2.5"],
    ["an unknown digest", "1.2.3.4.5"],
  ])("7.3 a signature digest of %s", async (_name, oid) => {
    const answer = tamper(GRANTED, ({ signerInfo }) => {
      constructed(member(signerInfo, 2)).valueBlock.value[0] = new asn1js.ObjectIdentifier({
        value: oid,
      });
    });
    expect(await outcome(answer)).toBe("weak_digest");
  });

  it("7.4 a message-digest that is not the digest of the TSTInfo, or not one value", async () => {
    const changed = tamper(GRANTED, (parts) => {
      flip(member(attribute(parts, OID.messageDigest), 1), 0, 5);
    });
    expect(await outcome(changed)).toBe("digest_mismatch");
    const absent = tamper(GRANTED, (parts) => {
      const at = parts.attributes().indexOf(attribute(parts, OID.messageDigest));
      parts.attributes().splice(at, 1);
    });
    expect(await outcome(absent)).toBe("digest_mismatch");
  });

  it("7.4 hashes the TSTInfo bytes as sent: another serial number with the old digest fails", async () => {
    const answer = tamper(GRANTED, ({ signedData }) => {
      const wrapper = member(member(signedData, 2), 1);
      const content = member(wrapper, 0);
      if (!(content instanceof asn1js.OctetString)) throw new Error("not an OCTET STRING");
      const tst = asn1js.fromDER(content.valueBlock.valueHexView.slice().buffer).result;
      constructed(tst).valueBlock.value[3] = new asn1js.Integer({ value: 7 });
      constructed(wrapper).valueBlock.value[0] = new asn1js.OctetString({
        valueHex: tst.toBER(false),
      });
    });
    expect(await outcome(answer)).toBe("digest_mismatch");
  });

  it("7.5 a signingCertificate attribute that is missing, or whose hash is not the signer's", async () => {
    const hashed = tamper(GRANTED, (parts) => {
      const id = member(member(attributeValue(parts, OID.signingCertificateV2), 0), 0);
      flip(id, 0, 0);
    });
    expect(await outcome(hashed)).toBe("signer_cert_mismatch");
    const missing = tamper(GRANTED, (parts) => {
      const at = parts.attributes().indexOf(attribute(parts, OID.signingCertificateV2));
      parts.attributes().splice(at, 1);
    });
    expect(await outcome(missing)).toBe("signer_cert_mismatch");
  });

  /** An `IssuerSerial` for a certificate of the vectors, appended to the first ESSCertIDv2 of the answer. */
  const withIssuerSerial = (change: (issuerSerial: asn1js.Sequence) => void): Uint8Array =>
    tamper(GRANTED, (parts) => {
      const der = readFileSync(join(dir, "tsa.crt"), "utf8").replace(/-----[A-Z ]+-----|\s/g, "");
      const signer = pkijs.Certificate.fromBER(new Uint8Array(Buffer.from(der, "base64")));
      const issuerSerial = new asn1js.Sequence({
        value: [
          new asn1js.Sequence({
            value: [
              new asn1js.Constructed({
                idBlock: { tagClass: 3, tagNumber: 4 },
                value: [signer.issuer.toSchema()],
              }),
            ],
          }),
          new asn1js.Integer({
            isHexOnly: true,
            valueHex: signer.serialNumber.valueBlock.valueHexView.slice().buffer,
          }),
        ],
      });
      change(issuerSerial);
      constructed(
        member(member(attributeValue(parts, OID.signingCertificateV2), 0), 0),
      ).valueBlock.value.push(issuerSerial);
    });

  it("7.5 an issuerSerial that is the signer's passes 7.5 (the signature, now over other attributes, is what fails)", async () => {
    expect(await outcome(withIssuerSerial(() => undefined))).toBe("bad_signature");
  });

  it("7.5 an issuerSerial that is not the signer's (serial number, issuer, or two names) is signer_cert_mismatch", async () => {
    const serial = withIssuerSerial((issuerSerial) => {
      issuerSerial.valueBlock.value[1] = new asn1js.Integer({ value: 123456 });
    });
    expect(await outcome(serial)).toBe("signer_cert_mismatch");
    const issuer = withIssuerSerial((issuerSerial) => {
      constructed(member(issuerSerial, 0)).valueBlock.value = [
        new asn1js.Constructed({
          idBlock: { tagClass: 3, tagNumber: 4 },
          value: [new pkijs.RelativeDistinguishedNames({ typesAndValues: [] }).toSchema()],
        }),
      ];
    });
    expect(await outcome(issuer)).toBe("signer_cert_mismatch");
    const two = withIssuerSerial((issuerSerial) => {
      constructed(member(issuerSerial, 0)).valueBlock.value.push(new asn1js.Null());
    });
    expect(await outcome(two)).toBe("signer_cert_mismatch");
    // the issuerSerial of the CA's own entry (the second id of the chain vector) is not the signer's
    const chain = read("granted-ess-chain.tsr");
    const moved = tamper(chain, (parts) => {
      const certs = member(attributeValue(parts, OID.signingCertificateV2), 0);
      const second = member(certs, 1);
      constructed(member(certs, 0)).valueBlock.value.push(member(second, 1));
    });
    expect(await outcome(moved)).toBe("signer_cert_mismatch");
  });

  it("7.5 a signer certificate the token does not carry", async () => {
    const answer = tamper(GRANTED, ({ signedData }) => {
      signedData.valueBlock.value.splice(3, 1);
    });
    expect(await outcome(answer)).toBe("signer_cert_mismatch");
  });

  it("7.6 a signature that does not verify, or a signature algorithm that disagrees with the digest", async () => {
    const flipped = tamper(GRANTED, ({ signerInfo }) => {
      flip(signerInfo, signerInfo.valueBlock.value.length - 1, 10);
    });
    expect(await outcome(flipped)).toBe("bad_signature");
    // the SignerInfo says SHA-256 but names ecdsa-with-SHA384
    const mismatched = tamper(GRANTED, ({ signerInfo }) => {
      constructed(member(signerInfo, 4)).valueBlock.value[0] = new asn1js.ObjectIdentifier({
        value: "1.2.840.10045.4.3.3",
      });
    });
    expect(await outcome(mismatched)).toBe("bad_signature");
    // an algorithm this module does not know (RSASSA-PSS needs parameters it does not read)
    const unknown = tamper(GRANTED, ({ signerInfo }) => {
      constructed(member(signerInfo, 4)).valueBlock.value[0] = new asn1js.ObjectIdentifier({
        value: "1.2.840.113549.1.1.10",
      });
    });
    expect(await outcome(unknown)).toBe("bad_signature");
    // an RSA algorithm over an EC key (with the NULL parameters RSA PKCS#1 has)
    const wrongKey = tamper(GRANTED, ({ signerInfo }) => {
      constructed(member(signerInfo, 4)).valueBlock.value = [
        new asn1js.ObjectIdentifier({ value: "1.2.840.113549.1.1.11" }),
        new asn1js.Null(),
      ];
    });
    expect(await outcome(wrongKey)).toBe("bad_signature");
  });

  it("7.7 an extended key usage that is not exactly a critical id-kp-timeStamping (certificates made by OpenSSL)", () => {
    const certificate = (file: string): pkijs.Certificate => {
      const der = readFileSync(join(dir, file), "utf8").replace(/-----[A-Z ]+-----|\s/g, "");
      return pkijs.Certificate.fromBER(new Uint8Array(Buffer.from(der, "base64")));
    };
    expect(hasTimeStampingUsage(certificate("tsa.crt"))).toBe(true);
    expect(hasTimeStampingUsage(certificate("eku-noncritical.crt"))).toBe(false);
    expect(hasTimeStampingUsage(certificate("eku-extra.crt"))).toBe(false);
    expect(hasTimeStampingUsage(certificate("eku-missing.crt"))).toBe(false);
    expect(hasTimeStampingUsage(certificate("eku-wrong.crt"))).toBe(false);
  });

  it("the checks run in their order: a bad signature is named before an untrusted authority", async () => {
    const flipped = tamper(GRANTED, ({ signerInfo }) => {
      flip(signerInfo, signerInfo.valueBlock.value.length - 1, 10);
    });
    expect(await outcome(flipped, { trustAnchorsPem: OTHER_ROOT })).toBe("bad_signature");
  });
});

describe("the TSA name and the limits of the result", () => {
  /** A certificate-shaped DER (a TBS of version-less shape: serial, signature, issuer, validity, subject), one array per RDN. */
  const withSubject = (...rdns: Array<Array<[string, string]>>): Uint8Array => {
    const subject = new asn1js.Sequence({
      value: rdns.map(
        (rdn) =>
          new asn1js.Set({
            value: rdn.map(
              ([type, value]) =>
                new asn1js.Sequence({
                  value: [
                    new asn1js.ObjectIdentifier({ value: type }),
                    new asn1js.Utf8String({ value }),
                  ],
                }),
            ),
          }),
      ),
    });
    const tbs = new asn1js.Sequence({
      value: [
        new asn1js.Integer({ value: 1 }),
        new asn1js.Sequence(),
        new asn1js.Sequence(),
        new asn1js.Sequence(),
        subject,
      ],
    });
    return new Uint8Array(new asn1js.Sequence({ value: [tbs] }).toBER(false));
  };
  const cn = (value: string): Uint8Array => withSubject([["2.5.4.3", value]]);
  const certificateText = (file: string): string | undefined => subjectText(certificateDer(file));

  it("is the subject as RFC 4514 writes it, most specific name first, with \\XX for anything but printable ASCII", () => {
    expect(
      subjectText(withSubject([["2.5.4.6", "EU"]], [["2.5.4.10", "Acme"]], [["2.5.4.3", "TSA 1"]])),
    ).toBe("CN=TSA 1, O=Acme, C=EU");
    expect(subjectText(cn("Tên\u0000\u202e đẹp\n"))).toBe(
      "CN=T\\C3\\AAn\\00\\E2\\80\\AE \\C4\\91\\E1\\BA\\B9p\\0A",
    );
    expect(subjectText(cn(' a,b+c"d\\e<f>g;h# '))).toBe('CN=\\ a\\,b\\+c\\"d\\\\e\\<f\\>g\\;h#\\ ');
    expect(subjectText(cn("#hash"))).toBe("CN=\\#hash");
  });

  it("agrees with OpenSSL's RFC 2253 writer on certificates it made (multi-valued RDN, non-ASCII, escapes)", () => {
    expect(certificateText("subject-multi.crt")).toBe("CN=z, O=T+CN=Multi");
    expect(certificateText("subject-unicode.crt")).toBe(
      "CN=\\#x, O=T\\C3\\AAn \\C4\\91\\E1\\BA\\B9p\\, a\\+b",
    );
  });

  it("writes a type without a short name as its dotted OID and the value as # and hex (RFC 4514 §2.4)", () => {
    const hexOf = (text: string): string => Buffer.from(text).toString("hex");
    expect(certificateText("subject-orgid.crt")).toBe(
      `CN=TSA, 2.5.4.97=#0c07${hexOf("VATPL-1")}, 2.5.4.5=#1303${hexOf("123")}, C=PL`,
    );
  });

  it("is refused (undefined) when empty, unreadable or longer than 256 characters", () => {
    expect(subjectText(withSubject())).toBeUndefined();
    expect(subjectText(withSubject([]))).toBeUndefined();
    expect(subjectText(new Uint8Array([0x30, 0x00]))).toBeUndefined();
    expect(subjectText(new Uint8Array([1, 2, 3]))).toBeUndefined();
    expect(subjectText(cn("a".repeat(253)))).toHaveLength(256);
    expect(subjectText(cn("a".repeat(254)))).toBeUndefined();
    expect(certificateText("subject-long.crt")).toBeUndefined();
  });

  it("the whole check records the signer's subject exactly, and a unit with a longer one is malformed_token", async () => {
    const result = await checkTimestampResponse(GRANTED, GOOD);
    expect(result.ok && result.tsa).toBe(
      "CN=Test time stamping unit (no legal value), O=Levyrail test",
    );
    expect(await outcome(read("unit-longsubj.tsr"))).toBe("malformed_token");
  });

  it("never throws, whatever byte of the answer is changed", async () => {
    for (let offset = 0; offset < GRANTED.length; offset += offset < 300 ? 1 : 7) {
      for (const value of [0x00, 0xff]) {
        const copy = GRANTED.slice();
        copy[offset] = value;
        await expect(checkTimestampResponse(copy, GOOD)).resolves.toBeDefined();
      }
    }
  }, 120_000);

  it("a changed byte anywhere in the signer certificate as carried is never ok", async () => {
    const der = Buffer.from(
      readFileSync(join(dir, "tsa.crt"), "utf8").replace(/-----[A-Z ]+-----|\s/g, ""),
      "base64",
    );
    const at = Buffer.from(GRANTED).indexOf(der);
    expect(at).toBeGreaterThan(0);
    for (let offset = at; offset < at + der.length; offset += 3) {
      const copy = GRANTED.slice();
      copy[offset] = (copy[offset] ?? 0) ^ 0x01;
      expect(await outcome(copy), `offset ${offset - at} of the certificate`).not.toBe("ok");
    }
  }, 120_000);
});

describe("the SignerInfo is read member by member, and the signer is found as the token says (ADR-035 §3.3 7.5)", () => {
  const signerDer = (): Uint8Array => {
    const text = readFileSync(join(dir, "tsa.crt"), "utf8").replace(/-----[A-Z ]+-----|\s/g, "");
    return new Uint8Array(Buffer.from(text, "base64"));
  };
  const signerCertificate = (): pkijs.Certificate => pkijs.Certificate.fromBER(signerDer().slice());
  const digestOf = (name: string): Uint8Array =>
    new Uint8Array(createHash(name).update(signerDer()).digest());
  const octets = (bytes: Uint8Array): asn1js.OctetString =>
    new asn1js.OctetString({ valueHex: bytes.slice().buffer });
  const keyIdOf = (certificate: pkijs.Certificate): Uint8Array => {
    const extension = certificate.extensions?.find((entry) => entry.extnID === "2.5.29.14");
    const value: unknown = extension?.parsedValue;
    if (!(value instanceof asn1js.OctetString)) throw new Error("no subject key identifier");
    return new Uint8Array(value.valueBlock.valueHexView);
  };
  const keyIdentifier = (bytes: Uint8Array): asn1js.Primitive =>
    new asn1js.Primitive({
      idBlock: { tagClass: 3, tagNumber: 0 },
      valueHex: bytes.slice().buffer,
    });
  /** Replaces the first ESSCertIDv2 of the answer. */
  const withId = (id: asn1js.BaseBlock): Uint8Array =>
    tamper(GRANTED, (parts) => {
      constructed(member(attributeValue(parts, OID.signingCertificateV2), 0)).valueBlock.value[0] =
        id;
    });
  const algorithm = (oid: string): asn1js.Sequence =>
    new asn1js.Sequence({ value: [new asn1js.ObjectIdentifier({ value: oid })] });

  it("finds the signer by its subject key identifier too; another one is signer_cert_mismatch", async () => {
    const found = tamper(GRANTED, ({ signerInfo }) => {
      signerInfo.valueBlock.value[0] = new asn1js.Integer({ value: 3 }); // RFC 5652 §5.3: 3 with a key identifier
      signerInfo.valueBlock.value[1] = keyIdentifier(keyIdOf(signerCertificate()));
    });
    expect(await outcome(found)).toBe("ok");
    const other = tamper(GRANTED, ({ signerInfo }) => {
      signerInfo.valueBlock.value[0] = new asn1js.Integer({ value: 3 });
      signerInfo.valueBlock.value[1] = keyIdentifier(Uint8Array.from([1, 2, 3]));
    });
    expect(await outcome(other)).toBe("signer_cert_mismatch");
  });

  it("an ESSCertIDv2 with its hash algorithm stated (SHA-384) names the signer; SHA-1 or an unknown one does not", async () => {
    const stated = (oid: string, hash: Uint8Array): asn1js.Sequence =>
      new asn1js.Sequence({ value: [algorithm(oid), octets(hash)] });
    // 7.5 passes (the attributes now differ from the signed ones, so the signature is what fails)
    expect(await outcome(withId(stated("2.16.840.1.101.3.4.2.2", digestOf("sha384"))))).toBe(
      "bad_signature",
    );
    expect(await outcome(withId(stated("1.3.14.3.2.26", digestOf("sha1"))))).toBe(
      "signer_cert_mismatch",
    );
    expect(await outcome(withId(stated("1.2.3.4.5", digestOf("sha256"))))).toBe(
      "signer_cert_mismatch",
    );
    expect(await outcome(withId(stated("2.16.840.1.101.3.4.2.2", digestOf("sha256"))))).toBe(
      "signer_cert_mismatch",
    );
    expect(await outcome(withId(new asn1js.Sequence({ value: [new asn1js.Null()] })))).toBe(
      "signer_cert_mismatch",
    );
    expect(await outcome(withId(new asn1js.Sequence({ value: [] })))).toBe("signer_cert_mismatch");
  });

  it("a signingCertificate that lists no certificate, or a v1 attribute that is not an ESSCertID, is signer_cert_mismatch", async () => {
    const empty = tamper(GRANTED, (parts) => {
      constructed(member(attributeValue(parts, OID.signingCertificateV2), 0)).valueBlock.value = [];
    });
    expect(await outcome(empty)).toBe("signer_cert_mismatch");
    const v1 = tamper(GRANTED, (parts) => {
      const entry = attribute(parts, OID.signingCertificateV2);
      constructed(entry).valueBlock.value[0] = new asn1js.ObjectIdentifier({
        value: OID.signingCertificate,
      });
      constructed(member(member(entry, 1), 0)).valueBlock.value = [
        new asn1js.Sequence({ value: [new asn1js.Null()] }),
      ];
    });
    expect(await outcome(v1)).toBe("signer_cert_mismatch");
  });

  it("a message-digest attribute with two values is digest_mismatch", async () => {
    const answer = tamper(GRANTED, (parts) => {
      const values = constructed(member(attribute(parts, OID.messageDigest), 1));
      values.valueBlock.value.push(values.valueBlock.value[0] as asn1js.BaseBlock);
    });
    expect(await outcome(answer)).toBe("digest_mismatch");
  });

  it("a SignerInfo that is not read as RFC 5652 §5.3 says is malformed_token", async () => {
    const cases: Array<(signerInfo: asn1js.Sequence) => void> = [
      (signerInfo) => void signerInfo.valueBlock.value.pop(), // no signature
      (signerInfo) => void signerInfo.valueBlock.value.push(new asn1js.Null()), // a member too many
      (signerInfo) => void (signerInfo.valueBlock.value[2] = new asn1js.Null()), // digest algorithm
      (signerInfo) => void (signerInfo.valueBlock.value[1] = new asn1js.Null()), // sid
      (signerInfo) => void (signerInfo.valueBlock.value[0] = new asn1js.Null()), // version
      (signerInfo) => constructed(member(signerInfo, 1)).valueBlock.value.push(new asn1js.Null()), // sid, a member too many
      (signerInfo) => constructed(member(signerInfo, 3)).valueBlock.value.push(new asn1js.Null()), // an attribute that is not
      (signerInfo) =>
        constructed(member(member(signerInfo, 3), 0)).valueBlock.value.push(new asn1js.Null()), // attribute, a member too many
      (signerInfo) =>
        void (constructed(member(member(signerInfo, 3), 0)).valueBlock.value[1] =
          new asn1js.Null()), // values not a SET
      (signerInfo) =>
        void (constructed(member(member(signerInfo, 3), 0)).valueBlock.value[0] =
          new asn1js.Null()), // type not an OID
    ];
    for (const [index, change] of cases.entries()) {
      const answer = tamper(GRANTED, ({ signerInfo }) => {
        change(signerInfo);
      });
      expect(await outcome(answer), `case ${index}`).toBe("malformed_token");
    }
  });

  it("an unsigned-attributes [1] is tolerated, and does not count as signed", async () => {
    const answer = tamper(GRANTED, ({ signerInfo }) => {
      signerInfo.valueBlock.value.push(
        new asn1js.Constructed({ idBlock: { tagClass: 3, tagNumber: 1 }, value: [] }),
      );
    });
    expect(await outcome(answer)).toBe("ok");
  });
});

// ---- the findings of the independent review of 7dfe06ed ----
const certificateDer = (file: string): Uint8Array =>
  new Uint8Array(
    Buffer.from(
      readFileSync(join(dir, file), "utf8").replace(/-----[A-Z ]+-----|\s/g, ""),
      "base64",
    ),
  );
const pemOf = (...files: string[]): string => files.map((file) => pem(file)).join("\n");
/** A token (a CMS ContentInfo) as the answer of an authority that granted it. */
const grantedWith = (token: Uint8Array): Uint8Array => {
  const content = asn1js.fromDER(token.slice().buffer).result;
  const status = new asn1js.Sequence({ value: [new asn1js.Integer({ value: 0 })] });
  return new Uint8Array(new asn1js.Sequence({ value: [status, content] }).toBER(false));
};

describe("a token that is signed by one key and carries the certificates of another (review of 7dfe06ed, blocking 1)", () => {
  const ATTACKER = read("tsa-attacker.tsr");

  it("an unrelated self-signed unit is not trusted, with or without the CA's certificates in the token", async () => {
    expect(await outcome(ATTACKER)).toBe("untrusted_tsa");
    expect(await outcome(ATTACKER, { trustAnchorsPem: pemOf("attacker.crt") })).toBe(
      "untrusted_tsa",
    );
  });

  it("the attack of the review: the attacker's certificate, a copy with one signature bit changed, then the genuine unit's", async () => {
    const copy = certificateDer("attacker.crt").slice();
    copy[copy.length - 1] = (copy[copy.length - 1] ?? 0) ^ 0x01;
    const forged = tamper(ATTACKER, ({ signedData }) => {
      const certificates = constructed(member(signedData, 3));
      certificates.valueBlock.value = [
        ...certificates.valueBlock.value,
        asn1js.fromDER(copy.slice().buffer).result,
        asn1js.fromDER(certificateDer("tsa.crt").slice().buffer).result,
      ];
    });
    expect(await outcome(forged)).toBe("untrusted_tsa");
  });
});

describe("the path is built by this module, with limits (review of 7dfe06ed, blocking 2 and 3)", () => {
  it("two CAs that certify each other end the search: untrusted_tsa, in a moment", async () => {
    const started = Date.now();
    expect(await outcome(read("crossed.tsr"), { trustAnchorsPem: OTHER_ROOT })).toBe(
      "untrusted_tsa",
    );
    expect(await outcome(read("crossed.tsr"))).toBe("untrusted_tsa");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("a CA with pathlen 0 may not have another CA below it, and may have the unit", async () => {
    expect(await outcome(read("too-long-path.tsr"))).toBe("untrusted_tsa");
    expect(await outcome(read("via-intermediate.tsr"))).toBe("ok"); // root -> CA pathlen 0 -> unit
  });

  it("a signature that is not the issuer's, anywhere in the path, is untrusted_tsa", async () => {
    const intermediate = Buffer.from(certificateDer("int.crt"));
    const answer = read("via-intermediate.tsr");
    const at = Buffer.from(answer).indexOf(intermediate);
    expect(at).toBeGreaterThan(0);
    const copy = answer.slice();
    copy[at + intermediate.length - 3] = (copy[at + intermediate.length - 3] ?? 0) ^ 0x01;
    expect(await outcome(copy)).toBe("untrusted_tsa");
    expect(await outcome(copy, { trustAnchorsPem: pem("int.crt") })).toBe("ok"); // anchored at the CA itself
  });

  it("a critical extension this module does not know makes the unit unusable (RFC 5280 §4.2)", async () => {
    expect(await outcome(read("crit-unknown.tsr"))).toBe("untrusted_tsa");
  });

  it("a unit whose key usage is not for signing is not a signer; one that is, is", () => {
    const at = new Date(GEN);
    const unit = (file: string) => loadCertificate(certificateDer(file));
    expect(usableSigner(unit("ku-wrong.crt") ?? failure(), at)).toBe(false);
    expect(usableSigner(unit("tsa.crt") ?? failure(), at)).toBe(true);
  });

  it("the digest the SignerInfo names is one the SignedData declares (RFC 5652 §5.1)", async () => {
    const answer = tamper(GRANTED, ({ signedData }) => {
      constructed(member(member(signedData, 1), 0)).valueBlock.value[0] =
        new asn1js.ObjectIdentifier({
          value: "2.16.840.1.101.3.4.2.2",
        });
    });
    expect(await outcome(answer)).toBe("malformed_token");
  });
});

function failure(): never {
  throw new Error("the vector does not load");
}

describe("7.7 through the whole check: tokens signed by units whose key usage is wrong (openssl cms -cades)", () => {
  it("a token of a good unit is accepted, the same token by a unit with a wrong EKU is bad_eku", async () => {
    expect(await outcome(grantedWith(read("cades-good.cms")))).toBe("ok");
    for (const unit of ["eku-noncritical", "eku-extra", "eku-missing", "eku-wrong"]) {
      expect(await outcome(grantedWith(read(`cades-${unit}.cms`))), unit).toBe("bad_eku");
    }
  });
});

describe("the signer is found by BOTH parts of the IssuerAndSerialNumber (review of 7dfe06ed)", () => {
  it("another serial number, or another issuer, finds no certificate: signer_cert_mismatch", async () => {
    const serial = tamper(GRANTED, ({ signerInfo }) => {
      constructed(member(signerInfo, 1)).valueBlock.value[1] = new asn1js.Integer({ value: 5 });
    });
    expect(await outcome(serial)).toBe("signer_cert_mismatch");
    const issuer = tamper(GRANTED, ({ signerInfo }) => {
      constructed(member(signerInfo, 1)).valueBlock.value[0] = new asn1js.Sequence({ value: [] });
    });
    expect(await outcome(issuer)).toBe("signer_cert_mismatch");
  });
});

describe("the path under the second independent review: every guard of chain.ts has its own vector", () => {
  it.each([
    ["an expired intermediate", "tsa-ca-expired.tsr"],
    ["an intermediate that is not valid yet", "tsa-ca-future.tsr"],
    ["an intermediate with cA FALSE", "tsa-ca-notca.tsr"],
    ["an intermediate with no basicConstraints", "tsa-ca-nobasic.tsr"],
    ["an intermediate whose key usage lacks keyCertSign", "tsa-ca-nokcs.tsr"],
    ["an intermediate with a critical extension nobody knows", "tsa-ca-critunk.tsr"],
    ["an intermediate certified with SHA-1", "tsa-ca-sha1.tsr"],
    ["a unit certified with SHA-1", "unit-sha1.tsr"],
    ["a unit with an RSA-1024 key", "rsa1024.tsr"],
    ["an intermediate with an RSA-1024 key", "tsa-ca-rsa1024.tsr"],
  ])("%s is untrusted_tsa", async (_name, file) => {
    expect(await outcome(read(file))).toBe("untrusted_tsa");
  });

  it("an expired anchor anchors nothing", async () => {
    expect(await outcome(read("tsa-oldroot.tsr"), { trustAnchorsPem: pem("oldroot.crt") })).toBe(
      "untrusted_tsa",
    );
  });

  it("a mesh of 6 CAs certified by each other ends in a moment (the step limit), as untrusted_tsa", async () => {
    const mesh = read("mesh.tsr");
    expect(mesh.length).toBeLessThan(64 * 1024);
    const started = Date.now();
    expect(await outcome(mesh)).toBe("untrusted_tsa");
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("the certificates are judged at the token's genTime, not at the clock of the check", async () => {
    // the unit's certificate ended two minutes after genTime; the check runs five minutes after it
    const later = new Date(GEN.getTime() + 300_000);
    expect(await outcome(read("short-lived.tsr"), { now: later })).toBe("ok");
    const unit = loadCertificate(certificateDer("short-lived.crt")) ?? failure();
    expect(usableSigner(unit, GEN)).toBe(true);
    expect(usableSigner(unit, later)).toBe(false);
    // the same for an issuing CA that ended two minutes after genTime
    expect(await outcome(read("tsa-ca-short.tsr"), { now: later })).toBe("ok");
  });
});

describe("7.5 the signingCertificate attributes: all of them name the signer, none is repeated", () => {
  const FROM_V1 = (): asn1js.Sequence => {
    let found: asn1js.Sequence | undefined;
    tamper(read("tsa-ess1.tsr"), (parts) => {
      found = attribute(parts, OID.signingCertificate);
    });
    return found ?? failure();
  };
  const add = (extra: asn1js.BaseBlock) =>
    tamper(GRANTED, ({ signerInfo }) => {
      constructed(member(signerInfo, 3)).valueBlock.value.push(extra);
    });

  it("a repeated v2 attribute is signer_cert_mismatch, not a fall back to v1", async () => {
    const repeated = tamper(GRANTED, (parts) => {
      constructed(member(parts.signerInfo, 3)).valueBlock.value.push(
        attribute(parts, OID.signingCertificateV2),
      );
    });
    expect(await outcome(repeated)).toBe("signer_cert_mismatch");
  });

  it("a v2 attribute with two values is signer_cert_mismatch", async () => {
    const two = tamper(GRANTED, (parts) => {
      const values = constructed(member(attribute(parts, OID.signingCertificateV2), 1));
      values.valueBlock.value.push(values.valueBlock.value[0] ?? failure());
    });
    expect(await outcome(two)).toBe("signer_cert_mismatch");
  });

  it("a valid v2 and a v1 that names another certificate is signer_cert_mismatch", async () => {
    const v1 = FROM_V1();
    flip(member(member(member(member(v1, 1), 0), 0), 0), 0, 3); // the certHash of the first ESSCertID
    expect(await outcome(add(v1))).toBe("signer_cert_mismatch");
  });

  it("a valid v2 and a valid v1 together pass this check (the signature, which the edit broke, is next)", async () => {
    expect(await outcome(add(FROM_V1()))).toBe("bad_signature");
  });
});

describe("the versions and integer types of SignedData and SignerInfo (RFC 5652)", () => {
  it("a SignerInfo version that does not match its sid, or is not an INTEGER, is malformed_token", async () => {
    for (const version of [0, 2, 3, 5]) {
      const changed = tamper(GRANTED, ({ signerInfo }) => {
        constructed(signerInfo).valueBlock.value[0] = new asn1js.Integer({ value: version });
      });
      expect(await outcome(changed), `version ${version}`).toBe("malformed_token");
    }
    const enumerated = tamper(GRANTED, ({ signerInfo }) => {
      constructed(signerInfo).valueBlock.value[0] = new asn1js.Enumerated({ value: 1 });
    });
    expect(await outcome(enumerated)).toBe("malformed_token");
  });

  it("an ENUMERATED in place of the SignedData version or of the serial number of the sid is malformed_token", async () => {
    const version = tamper(GRANTED, ({ signedData }) => {
      constructed(signedData).valueBlock.value[0] = new asn1js.Enumerated({ value: 3 });
    });
    expect(await outcome(version)).toBe("malformed_token");
    const serial = tamper(GRANTED, ({ signerInfo }) => {
      constructed(member(signerInfo, 1)).valueBlock.value[1] = new asn1js.Enumerated({ value: 5 });
    });
    expect(await outcome(serial)).toBe("malformed_token");
  });
});

describe("third independent review: what an intermediate may carry, anchors, renewed units, time precision", () => {
  it("an intermediate with nameConstraints (not applied here) or an EKU without time stamping is untrusted_tsa; one with timeStamping passes", async () => {
    expect(await outcome(read("tsa-ca-nameconstr.tsr"))).toBe("untrusted_tsa");
    expect(await outcome(read("tsa-ca-eku-server.tsr"))).toBe("untrusted_tsa");
    expect(await outcome(read("tsa-ca-eku-ts.tsr"))).toBe("ok");
  });

  it("an anchor is found by the unit's issuer name: the same key under another name anchors nothing", async () => {
    expect(await outcome(GRANTED, { trustAnchorsPem: pem("ca-renamed.crt") })).toBe(
      "untrusted_tsa",
    );
  });

  it("an anchor's own extensions are the operator's to judge: an unknown critical one does not stop it", async () => {
    expect(await outcome(GRANTED, { trustAnchorsPem: pem("ca-critanchor.crt") })).toBe("ok");
  });

  it("a curve outside P-256, P-384 and P-521 is untrusted_tsa", async () => {
    expect(await outcome(read("tsa-bp.tsr"), { trustAnchorsPem: pem("bp-root.crt") })).toBe(
      "untrusted_tsa",
    );
  });

  it("with a renewed unit certificate (same key identifier) the one the attributes name is the signer, in any order", async () => {
    const renewed = certificateDer("tsa-renewed.crt");
    const signerCertificate = (): pkijs.Certificate =>
      pkijs.Certificate.fromBER(Uint8Array.from(certificateDer("tsa.crt")).buffer);
    const keyIdOf = (certificate: pkijs.Certificate): Uint8Array => {
      const value: unknown = certificate.extensions?.find(
        (entry) => entry.extnID === "2.5.29.14",
      )?.parsedValue;
      if (!(value instanceof asn1js.OctetString)) throw new Error("no subject key identifier");
      return new Uint8Array(value.valueBlock.valueHexView);
    };
    const keyIdentifier = (bytes: Uint8Array): asn1js.Primitive =>
      new asn1js.Primitive({
        idBlock: { tagClass: 3, tagNumber: 0 },
        valueHex: bytes.slice().buffer,
      });
    for (const first of [true, false]) {
      const answer = tamper(GRANTED, ({ signedData, signerInfo }) => {
        signerInfo.valueBlock.value[0] = new asn1js.Integer({ value: 3 });
        signerInfo.valueBlock.value[1] = keyIdentifier(keyIdOf(signerCertificate()));
        const certificates = constructed(member(signedData, 3));
        const genuine = certificates.valueBlock.value.filter((_, index) => index === 0);
        const extra = asn1js.fromDER(renewed.slice().buffer).result;
        certificates.valueBlock.value = first ? [extra, ...genuine] : [...genuine, extra];
      });
      expect(await outcome(answer), first ? "renewed first" : "renewed last").toBe("ok");
    }
  });

  it("a SignerInfo with a key identifier and version 1 is malformed_token", async () => {
    const keyId = new Uint8Array(20).fill(7);
    const answer = tamper(GRANTED, ({ signerInfo }) => {
      signerInfo.valueBlock.value[1] = new asn1js.Primitive({
        idBlock: { tagClass: 3, tagNumber: 0 },
        valueHex: keyId.buffer,
      });
    });
    expect(await outcome(answer)).toBe("malformed_token");
  });
});

describe("an AlgorithmIdentifier has one shape: its parameters are not under the signature (C13 S1 on #2038)", () => {
  /** Replace the parameters of the AlgorithmIdentifier at `path` (members of the SignedData / SignerInfo). */
  const withParameters = (
    where: "signedDataDigest" | "signerInfoDigest" | "signature",
    parameters: asn1js.BaseBlock | undefined,
  ): Uint8Array =>
    tamper(GRANTED, ({ signedData, signerInfo }) => {
      const algorithm =
        where === "signedDataDigest"
          ? constructed(member(constructed(member(signedData, 1)), 0))
          : constructed(member(signerInfo, where === "signerInfoDigest" ? 2 : 4));
      algorithm.valueBlock.value = [
        algorithm.valueBlock.value[0] ?? failure(),
        ...(parameters === undefined ? [] : [parameters]),
      ];
    });
  const foreign = (): asn1js.BaseBlock =>
    new asn1js.Primitive({ idBlock: { tagClass: 2, tagNumber: 26 }, valueHex: new ArrayBuffer(0) });

  it.each(["signedDataDigest", "signerInfoDigest"] as const)(
    "a digest algorithm (%s) with parameters other than NULL is malformed_token; absent or NULL pass",
    async (where) => {
      expect(await outcome(withParameters(where, foreign()))).toBe("malformed_token");
      expect(await outcome(withParameters(where, new asn1js.Integer({ value: 1 })))).toBe(
        "malformed_token",
      );
      expect(await outcome(withParameters(where, new asn1js.Null()))).toBe("ok");
      expect(await outcome(withParameters(where, undefined))).toBe("ok");
    },
  );

  it("an ECDSA signature algorithm has no parameters, and an RSA one has a NULL: anything else is malformed_token", async () => {
    expect(await outcome(withParameters("signature", foreign()))).toBe("malformed_token");
    expect(await outcome(withParameters("signature", new asn1js.Null()))).toBe("malformed_token");
    expect(await outcome(withParameters("signature", undefined))).toBe("ok");
    const rsa = read("rsa.tsr");
    const edited = tamper(rsa, ({ signerInfo }) => {
      const algorithm = constructed(member(signerInfo, 4));
      algorithm.valueBlock.value = [algorithm.valueBlock.value[0] ?? failure()];
    });
    expect(await outcome(edited)).toBe("malformed_token");
    expect(await outcome(rsa)).toBe("ok");
  });
});
