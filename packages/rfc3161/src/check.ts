import * as pkijs from "pkijs";
import { checkAnswerStructure } from "./answer.js";
import type { TsaRejectReason } from "./reasons.js";
import { checkSignature } from "./signature.js";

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
      /** Printable ASCII, at most 256 characters: the TSA name of the TSTInfo, else the signer's subject. */
      tsa: string;
    }
  | { ok: false; reason: TsaRejectReason; status?: number };

const MAX_TSA_LENGTH = 256;
const PEM_BLOCK = /-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+?)-----END CERTIFICATE-----/g;
const NAME_TYPES: Readonly<Record<string, string>> = {
  "2.5.4.3": "CN",
  "2.5.4.5": "serialNumber",
  "2.5.4.6": "C",
  "2.5.4.7": "L",
  "2.5.4.8": "ST",
  "2.5.4.10": "O",
  "2.5.4.11": "OU",
};

/** The certificates of a PEM bundle; a block that is not a certificate is ignored (and anchors nothing). */
function parseAnchors(pem: string): pkijs.Certificate[] {
  const anchors: pkijs.Certificate[] = [];
  for (const match of pem.matchAll(PEM_BLOCK)) {
    try {
      const der = Buffer.from((match[1] ?? "").replace(/\s+/g, ""), "base64");
      anchors.push(pkijs.Certificate.fromBER(new Uint8Array(der)));
    } catch {
      // not a certificate: it anchors nothing
    }
  }
  return anchors;
}

/** A distinguished name as `CN=…, O=…`, printable ASCII only (anything else is `?`), at most 256 characters. */
export function nameText(name: pkijs.RelativeDistinguishedNames): string {
  const text = name.typesAndValues
    .map((entry) => `${NAME_TYPES[entry.type] ?? entry.type}=${entry.value.valueBlock.value}`)
    .join(", ");
  return text.replace(/[^ -~]/gu, "?").slice(0, MAX_TSA_LENGTH);
}

/** The `tsa` member of the TSTInfo when it is a directoryName, else `undefined`. */
function tstInfoTsa(tstInfo: pkijs.TSTInfo): string | undefined {
  const name = tstInfo.tsa;
  return name !== undefined &&
    name.type === 4 &&
    name.value instanceof pkijs.RelativeDistinguishedNames
    ? nameText(name.value)
    : undefined;
}

/**
 * Checks 1–8 of ADR-035 §3.3 on a whole `TimeStampResp`, in that order, each with its own closed reason.
 * Pure: no network, database or clock (`now` is passed in). It never throws on an answer, whatever its
 * bytes; a `root` that is not 32 bytes is the caller's error and throws, as `buildTimestampRequest` does.
 * Revocation is NOT checked, and "qualified" is never decided (ADR-035 §3.3).
 */
export async function checkTimestampResponse(
  response: Uint8Array,
  expect: CheckTimestampExpectation,
): Promise<CheckTimestampResult> {
  const structure = checkAnswerStructure(response, expect);
  if (!structure.ok) {
    return structure.status === undefined
      ? { ok: false, reason: structure.reason }
      : { ok: false, reason: structure.reason, status: structure.status };
  }
  const { answer } = structure;
  let signature: ReturnType<typeof checkSignature>;
  try {
    signature = checkSignature(answer);
  } catch {
    // a structure the library cannot read after the walk of checks 1–6 accepted it: not a usable token
    return { ok: false, reason: "malformed_token" };
  }
  if (!signature.ok) return { ok: false, reason: signature.reason };
  try {
    const anchors = parseAnchors(expect.trustAnchorsPem);
    if (anchors.length === 0) return { ok: false, reason: "untrusted_tsa" };
    const carried = answer.certificates.map((der) => pkijs.Certificate.fromBER(der.slice()));
    const signerDer = signature.signer.raw;
    const signer = pkijs.Certificate.fromBER(new Uint8Array(signerDer));
    const engine = new pkijs.CertificateChainValidationEngine({
      trustedCerts: anchors,
      // the end-entity certificate is the last of `certs`
      certs: [
        ...carried.filter(
          (certificate) => !Buffer.from(certificate.toSchema().toBER()).equals(signerDer),
        ),
        signer,
      ],
      checkDate: answer.genTime,
    });
    const chain = await engine.verify({ passedWhenNotRevValues: true });
    if (!chain.result) return { ok: false, reason: "untrusted_tsa" };
    const tsa = tstInfoTsa(answer.tstInfo) ?? nameText(signer.subject);
    return { ok: true, token: answer.token, genTime: answer.genTime, tsa };
  } catch {
    return { ok: false, reason: "untrusted_tsa" };
  }
}
