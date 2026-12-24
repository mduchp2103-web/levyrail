import { X509Certificate, createHash, verify as cryptoVerify } from "node:crypto";
import * as asn1js from "asn1js";
import * as pkijs from "pkijs";
import type { ParsedAnswer, SignerInfoParts } from "./answer.js";
import type { TsaRejectReason } from "./reasons.js";

const ID_CONTENT_TYPE = "1.2.840.113549.1.9.3";
const ID_MESSAGE_DIGEST = "1.2.840.113549.1.9.4";
const ID_SIGNING_CERTIFICATE = "1.2.840.113549.1.9.16.2.12";
const ID_SIGNING_CERTIFICATE_V2 = "1.2.840.113549.1.9.16.2.47";
const TST_INFO_CONTENT_TYPE = "1.2.840.113549.1.9.16.1.4";
const ID_KP_TIME_STAMPING = "1.3.6.1.5.5.7.3.8";
const EXT_KEY_USAGE = "2.5.29.37";
/** SHA-256 and stronger: the digests allowed for the signature (ADR-035 §3.3 7.3). */
const STRONG_DIGESTS: Readonly<Record<string, string>> = {
  "2.16.840.1.101.3.4.2.1": "sha256",
  "2.16.840.1.101.3.4.2.2": "sha384",
  "2.16.840.1.101.3.4.2.3": "sha512",
};
/** The hash of an ESSCertID: SHA-1 for the v1 attribute (RFC 3161 §2.4.1), the stated one for v2. */
const ESS_DIGESTS: Readonly<Record<string, string>> = {
  ...STRONG_DIGESTS,
  "1.3.14.3.2.26": "sha1",
};
/** Signature algorithms: [family, digest or undefined when the digest comes from the SignerInfo]. */
const SIGNATURE_ALGORITHMS: Readonly<
  Record<string, readonly [family: "rsa" | "ecdsa", digest?: string]>
> = {
  "1.2.840.113549.1.1.1": ["rsa"],
  "1.2.840.113549.1.1.11": ["rsa", "sha256"],
  "1.2.840.113549.1.1.12": ["rsa", "sha384"],
  "1.2.840.113549.1.1.13": ["rsa", "sha512"],
  "1.2.840.10045.2.1": ["ecdsa"],
  "1.2.840.10045.4.3.2": ["ecdsa", "sha256"],
  "1.2.840.10045.4.3.3": ["ecdsa", "sha384"],
  "1.2.840.10045.4.3.4": ["ecdsa", "sha512"],
};

export type SignatureCheck =
  { ok: true; signer: X509Certificate } | { ok: false; reason: TsaRejectReason };

const fail = (reason: TsaRejectReason): SignatureCheck => ({ ok: false, reason });

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b));
const view = (block: asn1js.OctetString): Uint8Array =>
  new Uint8Array(block.valueBlock.valueHexView);
const sha = (name: string, data: Uint8Array): Uint8Array =>
  new Uint8Array(createHash(name).update(data).digest());

/** The one value of the signed attribute with this type; `undefined` when absent, repeated or not single-valued. */
function attributeValue(
  attributes: SignerInfoParts["attributes"],
  type: string,
): asn1js.BaseBlock | undefined {
  const found = (attributes ?? []).filter((attribute) => attribute.type === type);
  const only = found.length === 1 ? found[0] : undefined;
  return only !== undefined && only.values.length === 1 ? only.values[0] : undefined;
}

/** The members of a SEQUENCE, else none. */
function members(block: asn1js.BaseBlock | undefined): asn1js.BaseBlock[] {
  return block instanceof asn1js.Sequence ? block.valueBlock.value : [];
}

interface EssCertificateId {
  digest: string;
  hash: Uint8Array;
  issuerSerial: asn1js.BaseBlock | undefined;
}

/**
 * The first `ESSCertID` / `ESSCertIDv2` of a `signingCertificate(V2)` attribute (RFC 2634 §5.4, RFC 5035,
 * RFC 5816): `SEQUENCE { certs SEQUENCE OF ESSCertID, policies OPTIONAL }`.
 */
function firstCertificateId(value: asn1js.BaseBlock, v2: boolean): EssCertificateId | undefined {
  const [certs] = members(value);
  const [id] = members(certs);
  const [first, second, third] = members(id);
  if (!v2) {
    // ESSCertID: certHash OCTET STRING, issuerSerial OPTIONAL
    return first instanceof asn1js.OctetString
      ? { digest: "sha1", hash: view(first), issuerSerial: second }
      : undefined;
  }
  // ESSCertIDv2: hashAlgorithm DEFAULT sha256, certHash OCTET STRING, issuerSerial OPTIONAL
  if (first instanceof asn1js.OctetString)
    return { digest: "sha256", hash: view(first), issuerSerial: second };
  const [algorithm] = members(first);
  if (algorithm instanceof asn1js.ObjectIdentifier && second instanceof asn1js.OctetString) {
    const digest = ESS_DIGESTS[algorithm.valueBlock.toString()];
    return digest === undefined || digest === "sha1"
      ? undefined
      : { digest, hash: view(second), issuerSerial: third };
  }
  return undefined;
}

/** `IssuerSerial ::= SEQUENCE { issuer GeneralNames, serialNumber INTEGER }` against the certificate. */
function issuerSerialMatches(
  issuerSerial: asn1js.BaseBlock,
  certificate: pkijs.Certificate,
): boolean {
  const [names, serial, ...extra] = members(issuerSerial);
  const [name, ...otherNames] = members(names);
  // exactly one directoryName [4], the issuer of the signer certificate
  if (
    !(serial instanceof asn1js.Integer) ||
    extra.length > 0 ||
    otherNames.length > 0 ||
    name === undefined
  )
    return false;
  if (name.idBlock.tagClass !== 3 || name.idBlock.tagNumber !== 4) return false;
  const [directory] = name instanceof asn1js.Constructed ? name.valueBlock.value : [];
  const issuer = new Uint8Array(certificate.issuer.toSchema().toBER());
  const wanted = hex(new Uint8Array(serial.valueBlock.valueHexView)).replace(/^(00)+(?=.)/, "");
  const actual = hex(new Uint8Array(certificate.serialNumber.valueBlock.valueHexView)).replace(
    /^(00)+(?=.)/,
    "",
  );
  return (
    directory !== undefined && same(new Uint8Array(directory.toBER()), issuer) && wanted === actual
  );
}

/** The signature of the SignerInfo over the DER of its signed attributes, with the key of `signer`. */
function signatureVerifies(
  answer: ParsedAnswer,
  signerInfo: SignerInfoParts,
  signer: X509Certificate,
  digest: string,
): boolean {
  const attributes = answer.signedAttributes;
  const algorithm = SIGNATURE_ALGORITHMS[signerInfo.signatureAlgorithm];
  if (attributes === undefined || algorithm === undefined) return false;
  const [family, named] = algorithm;
  if (named !== undefined && named !== digest) return false;
  // RFC 5652 §5.4: the signature is over the attributes as an explicit SET (tag 0x31), not the implicit [0]
  const data = Uint8Array.from(attributes);
  data[0] = 0x31;
  const signature = signerInfo.signature;
  try {
    const { asymmetricKeyType } = signer.publicKey;
    if (asymmetricKeyType !== (family === "rsa" ? "rsa" : "ec")) return false;
    return cryptoVerify(
      digest,
      data,
      family === "rsa" ? signer.publicKey : { key: signer.publicKey, dsaEncoding: "der" },
      signature,
    );
  } catch {
    return false;
  }
}

/** Check 7.7: the extended key usage is exactly `id-kp-timeStamping` and is marked critical (RFC 3161 §2.3). */
export function hasTimeStampingUsage(certificate: pkijs.Certificate): boolean {
  const usage = certificate.extensions?.find((extension) => extension.extnID === EXT_KEY_USAGE);
  const purposes =
    usage?.parsedValue instanceof pkijs.ExtKeyUsage ? usage.parsedValue.keyPurposes : [];
  return (
    usage !== undefined &&
    usage.critical &&
    purposes.length === 1 &&
    purposes[0] === ID_KP_TIME_STAMPING
  );
}

/** Checks 7.1–7.7 of ADR-035 §3.3, each with its own reason. Check 8 (the chain) is in `./chain.ts`, called by `./check.ts`. */
export function checkSignature(answer: ParsedAnswer): SignatureCheck {
  const { signerInfo } = answer;
  const attributes = signerInfo.attributes;
  // 7.1
  if (attributes === undefined || answer.signedAttributes === undefined)
    return fail("no_signed_attributes");
  // 7.2
  const contentType = attributeValue(attributes, ID_CONTENT_TYPE);
  if (
    !(contentType instanceof asn1js.ObjectIdentifier) ||
    contentType.valueBlock.toString() !== TST_INFO_CONTENT_TYPE
  ) {
    return fail("bad_content_type");
  }
  // 7.3: the digest of the signature, from a closed list (SHA-1, MD5 and anything unknown are refused)
  const digest = STRONG_DIGESTS[signerInfo.digestAlgorithm];
  if (digest === undefined) return fail("weak_digest");
  // RFC 5652 §5.1: the digest algorithm of the SignerInfo is one the SignedData declares
  if (!answer.digestAlgorithms.includes(signerInfo.digestAlgorithm)) return fail("malformed_token");
  // 7.4: over the TSTInfo bytes as sent
  const messageDigest = attributeValue(attributes, ID_MESSAGE_DIGEST);
  if (
    !(messageDigest instanceof asn1js.OctetString) ||
    !same(view(messageDigest), sha(digest, answer.tstInfoDer))
  ) {
    return fail("digest_mismatch");
  }
  // 7.5: the signer certificate is one the token carries that the SignerInfo names, and that every
  // signingCertificate / signingCertificateV2 attribute present (single-valued, none repeated) names by
  // hash (and issuerSerial when given); at least one of the two attributes must be there. With two
  // certificates on one key (a renewed unit) the one the attributes name is the signer.
  const present = [ID_SIGNING_CERTIFICATE_V2, ID_SIGNING_CERTIFICATE].filter((type) =>
    attributes.some((attribute) => attribute.type === type),
  );
  const named = (der: Uint8Array, certificate: pkijs.Certificate, type: string): boolean => {
    const value = attributeValue(attributes, type);
    const ess =
      value === undefined
        ? undefined
        : firstCertificateId(value, type === ID_SIGNING_CERTIFICATE_V2);
    return (
      ess !== undefined &&
      same(ess.hash, sha(ess.digest, der)) &&
      (ess.issuerSerial === undefined || issuerSerialMatches(ess.issuerSerial, certificate))
    );
  };
  const signerDer =
    present.length === 0
      ? undefined
      : answer.certificates.find((der) => {
          try {
            const certificate = pkijs.Certificate.fromBER(Uint8Array.from(der).buffer);
            const { sid } = signerInfo;
            let isSigner: boolean;
            if (sid.kind === "issuerSerial") {
              const serial = hex(
                new Uint8Array(certificate.serialNumber.valueBlock.valueHexView),
              ).replace(/^(00)+(?=.)/, "");
              isSigner =
                same(new Uint8Array(certificate.issuer.toSchema().toBER()), sid.issuer) &&
                serial === sid.serialHex;
            } else {
              const keyId: unknown = certificate.extensions?.find(
                (extension) => extension.extnID === "2.5.29.14",
              )?.parsedValue;
              isSigner = keyId instanceof asn1js.OctetString && same(view(keyId), sid.keyId);
            }
            return isSigner && present.every((type) => named(der, certificate, type));
          } catch {
            return false;
          }
        });
  if (signerDer === undefined) return fail("signer_cert_mismatch");
  const certificate = pkijs.Certificate.fromBER(Uint8Array.from(signerDer).buffer);
  const signer = new X509Certificate(Buffer.from(signerDer));
  // 7.6
  if (!signatureVerifies(answer, signerInfo, signer, digest)) return fail("bad_signature");
  // 7.7
  if (!hasTimeStampingUsage(certificate)) return fail("bad_eku");
  return { ok: true, signer };
}
