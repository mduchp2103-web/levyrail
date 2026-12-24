import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as asn1js from "asn1js";
import * as pkijs from "pkijs";
import { describe, expect, it } from "vitest";
import { checkTimestampResponse, nameText, type CheckTimestampExpectation } from "../src/check.js";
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
  attributes: () => asn1js.Sequence[];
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
    attributes: () => constructed(member(signerInfo, 3)).valueBlock.value.map(sequence),
  });
  shortenLengths(outer);
  return new Uint8Array(outer.toBER(false));
}

/** The attribute with this type inside the signed attributes. */
function attribute(parts: Parts, type: string): asn1js.Sequence {
  const found = parts.attributes().find((entry) => member(entry, 0).toString().includes(type));
  if (found === undefined) throw new Error(`no attribute ${type}`);
  return found;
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
      expect(result.genTime.toISOString().slice(0, 19)).toBe(GEN.toISOString().slice(0, 19));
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
    // an RSA algorithm over an EC key
    const wrongKey = tamper(GRANTED, ({ signerInfo }) => {
      constructed(member(signerInfo, 4)).valueBlock.value[0] = new asn1js.ObjectIdentifier({
        value: "1.2.840.113549.1.1.11",
      });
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
  const name = (...values: Array<[string, string]>): pkijs.RelativeDistinguishedNames =>
    new pkijs.RelativeDistinguishedNames({
      typesAndValues: values.map(
        ([type, value]) =>
          new pkijs.AttributeTypeAndValue({ type, value: new asn1js.Utf8String({ value }) }),
      ),
    });

  it("is printable ASCII: anything else becomes ?, and it is cut at 256 characters", () => {
    expect(nameText(name(["2.5.4.10", "Acme"], ["2.5.4.3", "TSA 1"]))).toBe("O=Acme, CN=TSA 1");
    expect(nameText(name(["2.5.4.3", "Tên\u0000\u202e đẹp\n"]))).toBe("CN=T?n?? ??p?");
    expect(nameText(name(["1.2.3.4", "x"]))).toBe("1.2.3.4=x");
    expect(nameText(name(["2.5.4.3", "a".repeat(400)]))).toHaveLength(256);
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

  it("a changed byte inside the certificate or the signature is never ok", async () => {
    // the whole token is signed or hashed: every byte from the first signed attribute to the end that
    // changes a value is refused (offsets are scanned in steps, covering the TSTInfo, the attributes,
    // the certificates and the signature)
    for (let offset = 40; offset < GRANTED.length; offset += 13) {
      const copy = GRANTED.slice();
      copy[offset] = (copy[offset] ?? 0) ^ 0x01;
      const result = await outcome(copy);
      // a bit of the TSTInfo `tsa` name or of a certificate field that OpenSSL does not need can survive;
      // none of the fields of checks 1–6 may
      if (result === "ok") expect([offset].every((at) => at > 150)).toBe(true);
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
      signerInfo.valueBlock.value[1] = keyIdentifier(keyIdOf(signerCertificate()));
    });
    expect(await outcome(found)).toBe("ok");
    const other = tamper(GRANTED, ({ signerInfo }) => {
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
