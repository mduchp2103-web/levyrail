import * as asn1js from "asn1js";
import * as pkijs from "pkijs";
import type { TsaRejectReason } from "./reasons.js";
import { rootImprint } from "./request.js";

/** `id-ct-TSTInfo`, RFC 3161 §2.4.2. */
const TST_INFO_CONTENT_TYPE = "1.2.840.113549.1.9.16.1.4";
const SHA256_OID = "2.16.840.1.101.3.4.2.1";
/** ADR-035 §3.2: the answer is capped at 64 KiB (the caller's bounded-http), the token at 16 KiB. */
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_TOKEN_BYTES = 16 * 1024;
/** ADR-035 §3.3 6: `genTime` within 10 minutes of the worker's clock. */
const MAX_CLOCK_SKEW_MS = 10 * 60 * 1000;
/** RFC 3161 §2.4.2 PKIStatus: granted (0) and grantedWithMods (1) carry a token. */
const GRANTED = 0;
const GRANTED_WITH_MODS = 1;

export interface AnswerExpectation {
  root: Uint8Array;
  nonce: Uint8Array;
  policyOid?: string;
  /** The batch's `built_at`: the token must not be older. */
  builtAt: Date;
  /** The worker's clock at receipt, passed in. */
  now: Date;
}

/** What checks 1–6 of ADR-035 §3.3 leave for the checks of the signature (7–8). */
export interface ParsedAnswer {
  /** The `TimeStampToken` DER (the CMS `ContentInfo`), exactly the bytes the authority sent. */
  token: Uint8Array;
  signedData: pkijs.SignedData;
  tstInfo: pkijs.TSTInfo;
  genTime: Date;
}

export type AnswerCheck =
  { ok: true; answer: ParsedAnswer } | { ok: false; reason: TsaRejectReason; status?: number };

const fail = (reason: TsaRejectReason, status?: number): AnswerCheck =>
  status === undefined ? { ok: false, reason } : { ok: false, reason, status };

/** The bytes of a positive INTEGER with its leading zeros removed, as hex. */
function unsignedHex(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("hex")
    .replace(/^(00)+/, "");
}

/**
 * Checks 1–6 of ADR-035 §3.3, in that order, on the whole `TimeStampResp`: the status, the shape of
 * the token, the imprint, the nonce, the policy and `genTime`. It does not look at the signature, the
 * certificate or the trust anchors (7–8): an answer that passes here is NOT yet fit to store.
 * Never throws on bad input: whatever cannot be read is `malformed_token`.
 */
export function checkAnswerStructure(response: Uint8Array, expect: AnswerExpectation): AnswerCheck {
  if (response.length === 0 || response.length > MAX_RESPONSE_BYTES) return fail("malformed_token");
  let parsed: ReturnType<typeof asn1js.fromBER>;
  let resp: pkijs.TimeStampResp;
  try {
    parsed = asn1js.fromBER(response.slice().buffer);
    if (
      parsed.offset === -1 || // not BER/DER at all
      parsed.offset !== response.length || // bytes after the value
      !(parsed.result instanceof asn1js.Sequence)
    ) {
      return fail("malformed_token");
    }
    resp = new pkijs.TimeStampResp({ schema: parsed.result });
  } catch {
    return fail("malformed_token");
  }

  // 1. the status: the text is never read out
  const status: number = resp.status.status;
  if (status !== GRANTED && status !== GRANTED_WITH_MODS) return fail("tsa_refused", status);

  // 2. a token that is a SignedData with exactly one SignerInfo over id-ct-TSTInfo
  const contentInfo = resp.timeStampToken;
  const tokenBlock = parsed.result.valueBlock.value[1];
  if (contentInfo === undefined || tokenBlock === undefined) return fail("malformed_token");
  const token = new Uint8Array(tokenBlock.valueBeforeDecodeView);
  if (token.length > MAX_TOKEN_BYTES) return fail("malformed_token");
  let signedData: pkijs.SignedData;
  let tstInfo: pkijs.TSTInfo;
  try {
    signedData = new pkijs.SignedData({ schema: contentInfo.content });
    const eContent = signedData.encapContentInfo.eContent;
    if (
      signedData.signerInfos.length !== 1 ||
      signedData.encapContentInfo.eContentType !== TST_INFO_CONTENT_TYPE ||
      eContent === undefined
    ) {
      return fail("malformed_token");
    }
    tstInfo = pkijs.TSTInfo.fromBER(eContent.getValue());
  } catch {
    return fail("malformed_token");
  }

  // 3. the imprint: SHA-256 of the 32 raw bytes of the root
  const imprint = tstInfo.messageImprint;
  const wanted = Buffer.from(rootImprint(expect.root));
  if (
    imprint.hashAlgorithm.algorithmId !== SHA256_OID ||
    !wanted.equals(Buffer.from(imprint.hashedMessage.valueBlock.valueHexView))
  ) {
    return fail("imprint_mismatch");
  }

  // 4. the nonce of the request, as a number (leading zeros are not part of its value)
  if (
    tstInfo.nonce === undefined ||
    unsignedHex(new Uint8Array(tstInfo.nonce.valueBlock.valueHexView)) !== unsignedHex(expect.nonce)
  ) {
    return fail("nonce_mismatch");
  }

  // 5. the policy, when one is configured
  if (expect.policyOid !== undefined && tstInfo.policy !== expect.policyOid) {
    return fail("policy_mismatch");
  }

  // 6. genTime within 10 minutes of the clock passed in, and not before the batch was built
  const genTime = tstInfo.genTime;
  if (
    Math.abs(genTime.getTime() - expect.now.getTime()) > MAX_CLOCK_SKEW_MS ||
    genTime.getTime() < expect.builtAt.getTime()
  ) {
    return fail("time_out_of_range");
  }

  return { ok: true, answer: { token, signedData, tstInfo, genTime } };
}
