import { checkAnswerStructure } from "./answer.js";
import { chainsToAnchor, loadCertificate, loadCertificates, usableSigner } from "./chain.js";
import type { TsaRejectReason } from "./reasons.js";
import { checkSignature } from "./signature.js";
import { subjectText } from "./name.js";

export interface CheckTimestampExpectation {
  /** The day's root, exactly 32 bytes. */
  root: Uint8Array;
  /** The nonce of the request, 8 bytes. */
  nonce: Uint8Array;
  /** `LEVYRAIL_TSA_POLICY_OID`, when set. */
  policyOid?: string;
  /** The batch's `built_at`: the token must not be older. */
  builtAt: Date;
  /** The worker's clock at receipt. */
  now: Date;
  /** `LEVYRAIL_TSA_TRUST`: the authority's published root or issuing CAs, in PEM (public data). */
  trustAnchorsPem: string;
}

export type CheckTimestampResult =
  | {
      ok: true;
      /** The `TimeStampToken` DER (a CMS `ContentInfo`), at most 16 KiB, exactly as sent. */
      token: Uint8Array;
      genTime: Date;
      /**
       * `genTime` exactly as the token writes it, `YYYYMMDDHHMMSS[.f]Z` (DER GeneralizedTime): `genTime`
       * is cut to milliseconds, this text keeps every fraction digit. It is not normalised (trailing zeros,
       * up to nine digits, as the parse accepts): a caller that stores it refuses what it cannot hold.
       */
      genTimeText: string;
      /** The signer certificate's subject, RFC 4514, printable ASCII (`\XX` escapes), at most 256 characters. */
      tsa: string;
    }
  | { ok: false; reason: TsaRejectReason; status?: number };

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+?)-----END CERTIFICATE-----/g;

/** The certificates of a PEM bundle; a block that is not a certificate is ignored (and anchors nothing). */
function parseAnchors(pem: string) {
  const ders: Uint8Array[] = [];
  for (const match of pem.matchAll(PEM_BLOCK)) {
    ders.push(new Uint8Array(Buffer.from((match[1] ?? "").replace(/\s+/g, ""), "base64")));
  }
  return loadCertificates(ders);
}

/**
 * True when `pem` holds at least one certificate block, every `-----BEGIN`/`-----END` marker belongs to one, and
 * every block is a certificate the check reads
 * (the same parse as an answer's anchors). For a caller's set-up: an anchor it cannot read would make
 * every answer `untrusted_tsa`, each a paid attempt.
 */
export function trustAnchorsReadable(pem: string): boolean {
  const blocks = [...pem.matchAll(PEM_BLOCK)];
  // a marker outside a matched block is a block the check would skip: cut, empty or not base64
  const rest = pem.replace(PEM_BLOCK, "");
  return (
    blocks.length > 0 &&
    !rest.includes("-----BEGIN") &&
    !rest.includes("-----END") &&
    blocks.every(
      (m) =>
        loadCertificate(new Uint8Array(Buffer.from((m[1] ?? "").replace(/\s+/g, ""), "base64"))) !==
        undefined,
    )
  );
}

/**
 * Checks 1–8 of ADR-035 §3.3 on a whole `TimeStampResp`, in that order, each with its own closed reason.
 * Pure: no network, database or clock (`now` is passed in). It never throws on an answer, whatever its
 * bytes; a `root` that is not 32 bytes is the caller's error and throws, as `buildTimestampRequest` does.
 * Revocation is NOT checked, and "qualified" is never decided (ADR-035 §3.3).
 */
function check(response: Uint8Array, expect: CheckTimestampExpectation): CheckTimestampResult {
  const structure = checkAnswerStructure(response, expect);
  if (!structure.ok) {
    return structure.status === undefined
      ? { ok: false, reason: structure.reason }
      : { ok: false, reason: structure.reason, status: structure.status };
  }
  const { answer } = structure;
  try {
    const signature = checkSignature(answer);
    if (!signature.ok) return { ok: false, reason: signature.reason };
    // 8: the signer certificate is the one the token's SignerInfo names (checked in 7.5), taken as
    // sent, and it chains to an anchor by the certificates the token carries
    const signer = loadCertificate(new Uint8Array(signature.signer.raw));
    const anchors = parseAnchors(expect.trustAnchorsPem);
    if (
      signer === undefined ||
      anchors.length === 0 ||
      !usableSigner(signer, answer.genTime) ||
      !chainsToAnchor(signer, loadCertificates(answer.certificates), anchors, answer.genTime)
    ) {
      return { ok: false, reason: "untrusted_tsa" };
    }
    // ADR-035 §3.4: the subject of the signer certificate, or no stamp is recorded
    const tsa = subjectText(signer.der);
    if (tsa === undefined) return { ok: false, reason: "malformed_token" };
    return { ok: true, token: answer.token, genTime: answer.genTime, genTimeText: answer.genTimeText, tsa }; // prettier-ignore
  } catch {
    // a structure the libraries cannot read after the walk of checks 1–6 accepted it
    return { ok: false, reason: "malformed_token" };
  }
}

/**
 * Checks 1–8 of ADR-035 §3.3, as `check` does, answered as a promise (the interface C1 confirmed, so a
 * later check that needs I/O does not change it). Never rejects on an answer.
 */
export async function checkTimestampResponse(
  response: Uint8Array,
  expect: CheckTimestampExpectation,
): Promise<CheckTimestampResult> {
  return Promise.resolve(check(response, expect));
}
