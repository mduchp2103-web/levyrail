import { X509Certificate } from "node:crypto";
import * as pkijs from "pkijs";

/** Extensions this module understands. Any other extension marked critical makes a certificate unusable (RFC 5280 §4.2). */
const KNOWN_EXTENSIONS = new Set([
  "2.5.29.14", // subjectKeyIdentifier
  "2.5.29.15", // keyUsage
  "2.5.29.17", // subjectAltName
  "2.5.29.19", // basicConstraints
  "2.5.29.32", // certificatePolicies (no policy is required of the path)
  "2.5.29.35", // authorityKeyIdentifier
  "2.5.29.37", // extKeyUsage
  "1.3.6.1.5.5.7.1.1", // authorityInfoAccess
]);
const KEY_USAGE = "2.5.29.15";
const BASIC_CONSTRAINTS = "2.5.29.19";
const NAME_CONSTRAINTS = "2.5.29.30";
const EXT_KEY_USAGE = "2.5.29.37";
const ID_KP_TIME_STAMPING = "1.3.6.1.5.5.7.3.8";
const ANY_EXTENDED_KEY_USAGE = "2.5.29.37.0";
/** A real chain is two or three certificates; this bounds the search, whatever the token carries. */
const MAX_DEPTH = 8;
const MAX_STEPS = 500;
/** keyUsage bits (RFC 5280 §4.2.1.3): digitalSignature 0, contentCommitment 1, keyCertSign 5, as pkijs reads them. */
const DIGITAL_SIGNATURE = 0x80;
const CONTENT_COMMITMENT = 0x40;
const KEY_CERT_SIGN = 0x04;

/** Certificate signature algorithms accepted on a link of the path: SHA-256/384/512 with RSA PKCS#1 or ECDSA. */
const STRONG_SIGNATURES = new Set([
  "1.2.840.113549.1.1.11", // sha256WithRSAEncryption
  "1.2.840.113549.1.1.12", // sha384WithRSAEncryption
  "1.2.840.113549.1.1.13", // sha512WithRSAEncryption
  "1.2.840.10045.4.3.2", // ecdsa-with-SHA256
  "1.2.840.10045.4.3.3", // ecdsa-with-SHA384
  "1.2.840.10045.4.3.4", // ecdsa-with-SHA512
]);
const STRONG_CURVES = new Set(["prime256v1", "secp384r1", "secp521r1"]);
const MIN_RSA_BITS = 2048;

export interface Certificate {
  der: Uint8Array;
  hex: string;
  x509: X509Certificate;
  parsed: pkijs.Certificate;
}

/** A certificate both libraries can read, or `undefined`. */
export function loadCertificate(der: Uint8Array): Certificate | undefined {
  try {
    return {
      der,
      hex: Buffer.from(der).toString("hex"),
      x509: new X509Certificate(Buffer.from(der)),
      parsed: pkijs.Certificate.fromBER(Uint8Array.from(der).buffer),
    };
  } catch {
    return undefined;
  }
}

/** The certificates once each (by their bytes), those that cannot be read left out. */
export function loadCertificates(ders: readonly Uint8Array[]): Certificate[] {
  const seen = new Map<string, Certificate>();
  for (const der of ders) {
    const certificate = loadCertificate(der);
    if (certificate !== undefined && !seen.has(certificate.hex))
      seen.set(certificate.hex, certificate);
  }
  return [...seen.values()];
}

function extensionOf(certificate: Certificate, id: string): pkijs.Extension | undefined {
  return certificate.parsed.extensions?.find((extension) => extension.extnID === id);
}

/** The key usage bits, or `undefined` when the certificate has no keyUsage extension. */
function keyUsageBits(certificate: Certificate): number | undefined {
  const parsed: unknown = extensionOf(certificate, KEY_USAGE)?.parsedValue;
  if (
    parsed === undefined ||
    typeof parsed !== "object" ||
    parsed === null ||
    !("valueBlock" in parsed)
  )
    return undefined;
  const view = (parsed as { valueBlock: { valueHexView: Uint8Array } }).valueBlock.valueHexView;
  return view[0] ?? 0;
}

/** The key is RSA of at least 2048 bits or ECDSA on P-256, P-384 or P-521. */
function strongKey(certificate: Certificate): boolean {
  const key = certificate.x509.publicKey;
  const details = key.asymmetricKeyDetails;
  if (key.asymmetricKeyType === "rsa") return (details?.modulusLength ?? 0) >= MIN_RSA_BITS;
  return key.asymmetricKeyType === "ec" && STRONG_CURVES.has(details?.namedCurve ?? "");
}

/** The certificate's own signature is made with a strong algorithm (not SHA-1, not MD5). */
function strongSignature(certificate: Certificate): boolean {
  return STRONG_SIGNATURES.has(certificate.parsed.signatureAlgorithm.algorithmId);
}

/**
 * What an intermediate may carry: no nameConstraints (this module cannot apply them, so a CA that has
 * them is not used, critical or not), and an extended key usage, when it has one, that allows time stamping.
 */
function intermediateAllowed(certificate: Certificate): boolean {
  if (extensionOf(certificate, NAME_CONSTRAINTS) !== undefined) return false;
  const extension = extensionOf(certificate, EXT_KEY_USAGE);
  if (extension === undefined) return true;
  const usage: unknown = extension.parsedValue;
  const purposes = usage instanceof pkijs.ExtKeyUsage ? usage.keyPurposes : [];
  return purposes.includes(ID_KP_TIME_STAMPING) || purposes.includes(ANY_EXTENDED_KEY_USAGE);
}

function validAt(certificate: Certificate, at: Date): boolean {
  const { notBefore, notAfter } = certificate.parsed;
  return notBefore.value.getTime() <= at.getTime() && at.getTime() <= notAfter.value.getTime();
}

function understood(certificate: Certificate): boolean {
  return (certificate.parsed.extensions ?? []).every(
    (extension) => !extension.critical || KNOWN_EXTENSIONS.has(extension.extnID),
  );
}

/** `basicConstraints` of a certificate that may issue: `cA` TRUE, and its `pathLenConstraint` when it has one. */
function constraintsOf(certificate: Certificate): { ca: boolean; pathLength: number | undefined } {
  const parsed = extensionOf(certificate, BASIC_CONSTRAINTS)?.parsedValue as
    pkijs.BasicConstraints | undefined;
  return parsed === undefined
    ? { ca: false, pathLength: undefined }
    : { ca: parsed.cA, pathLength: parsed.pathLenConstraint as number | undefined };
}

/** What RFC 3161 and RFC 5280 ask of the signer certificate itself: readable extensions, valid at `at`, may sign. */
export function usableSigner(certificate: Certificate, at: Date): boolean {
  const bits = keyUsageBits(certificate);
  return (
    understood(certificate) &&
    validAt(certificate, at) &&
    strongKey(certificate) &&
    (bits === undefined || (bits & (DIGITAL_SIGNATURE | CONTENT_COMMITMENT)) !== 0)
  );
}

/**
 * Whether `leaf` chains to one of `anchors`, each certificate valid at `at`, each signature checked,
 * each issuer a CA that may sign certificates, its path length respected, no unknown critical
 * extension on the unit or an intermediate (an anchor's are the operator's to judge), every certificate
 * below an anchor signed with SHA-256 or stronger, and keys of a usable size. The search walks the certificates the token carries with a visited set, a depth limit and a
 * step limit, so a token of crossed certificates ends. Revocation is not looked at, and the
 * anchors are authorities (an issuing CA or a root), not the signer itself.
 */
export function chainsToAnchor(
  leaf: Certificate,
  carried: readonly Certificate[],
  anchors: readonly Certificate[],
  at: Date,
): boolean {
  const anchorHexes = new Set(anchors.map((anchor) => anchor.hex));
  const issuers = [
    ...anchors,
    ...carried.filter((certificate) => !anchorHexes.has(certificate.hex)),
  ];
  let steps = 0;
  const walk = (
    subject: Certificate,
    path: ReadonlySet<string>,
    intermediates: number,
  ): boolean => {
    // (the visited set and the depth limit are also backed by the step limit below)
    if (path.size > MAX_DEPTH) return false;
    for (const candidate of issuers) {
      steps += 1;
      if (steps > MAX_STEPS) return false;
      if (path.has(candidate.hex)) continue;
      const bits = keyUsageBits(candidate);
      const { ca, pathLength } = constraintsOf(candidate);
      const anchor = anchorHexes.has(candidate.hex);
      if (
        !strongSignature(subject) ||
        !strongKey(candidate) ||
        !ca ||
        !validAt(candidate, at) ||
        (!anchor && (!understood(candidate) || !intermediateAllowed(candidate))) ||
        // keyCertSign: also enforced by `checkIssued` below; kept explicit so the rule reads in one place
        (bits !== undefined && (bits & KEY_CERT_SIGN) === 0) ||
        (pathLength !== undefined && intermediates > pathLength) ||
        !subject.x509.checkIssued(candidate.x509) ||
        !subject.x509.verify(candidate.x509.publicKey)
      ) {
        continue;
      }
      if (anchor || walk(candidate, new Set([...path, candidate.hex]), intermediates + 1))
        return true;
    }
    return false;
  };
  return walk(leaf, new Set([leaf.hex]), 0);
}
