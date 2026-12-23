import * as asn1js from "asn1js";
import * as pkijs from "pkijs";
import type { TsaRejectReason } from "./reasons.js";
import { rootImprint } from "./request.js";

/** `id-ct-TSTInfo`, RFC 3161 §2.4.2. */
const TST_INFO_CONTENT_TYPE = "1.2.840.113549.1.9.16.1.4";
/** `id-signedData`, RFC 5652 §5.1: the type of the token's `ContentInfo`. */
const SIGNED_DATA_OID = "1.2.840.113549.1.7.2";
const SHA256_OID = "2.16.840.1.101.3.4.2.1";
/** ADR-035 §3.2: the answer is capped at 64 KiB (the caller's bounded-http), the token at 16 KiB. */
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_TOKEN_BYTES = 16 * 1024;
/** ADR-035 §3.3 6: `genTime` within 10 minutes of the worker's clock. */
const MAX_CLOCK_SKEW_MS = 10 * 60 * 1000;
/** RFC 3161 §2.4.2 PKIStatus: granted (0) and grantedWithMods (1) carry a token. */
const GRANTED = 0;
const GRANTED_WITH_MODS = 1;
/** RFC 5652 §5.1: version, digestAlgorithms, encapContentInfo, [0] certificates, [1] crls, signerInfos. */
const MAX_SIGNED_DATA_MEMBERS = 6;
/** `GeneralizedTime` in DER (RFC 3161 §2.4.2): UTC, with an optional fraction. */
const GENERALIZED_TIME = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d{1,9}))?Z$/;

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

/** The value of a DER INTEGER (two's complement, big-endian), or `undefined` when it is empty. */
function integerValue(block: asn1js.Integer): bigint | undefined {
  const bytes = new Uint8Array(block.valueBlock.valueHexView);
  if (bytes.length === 0) return undefined;
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return (bytes[0] ?? 0) >= 0x80 ? value - (1n << BigInt(8 * bytes.length)) : value;
}

/**
 * The instant of a DER `GeneralizedTime`, read from the text itself (never from a library's date
 * conversion): `YYYYMMDDHHMMSS[.f+]Z` with a real calendar date and time of day. A text without the
 * `Z`, with a leap second, an impossible date or an exponent is not a time: `undefined`.
 */
function generalizedTime(text: string): Date | undefined {
  const match = GENERALIZED_TIME.exec(text);
  if (match === null) return undefined;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const millis = Number((match[7] ?? "").padEnd(3, "0").slice(0, 3));
  const time = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  const date = new Date(time);
  const same =
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return same && year >= 1970 && hour <= 23 && minute <= 59 && second <= 59 ? date : undefined;
}

/**
 * Checks 1–6 of ADR-035 §3.3, in that order, on the whole `TimeStampResp`: the status, the shape of
 * the token, the imprint, the nonce, the policy and `genTime`. It does not look at the signature, the
 * certificate or the trust anchors (7–8): an answer that passes here is NOT yet fit to store.
 * Never throws on bad input: whatever cannot be read is `malformed_token`. A `root` that is not 32
 * bytes is the caller's error and throws a `RangeError`, as `buildTimestampRequest` does.
 */
export function checkAnswerStructure(response: Uint8Array, expect: AnswerExpectation): AnswerCheck {
  // an own copy: a Node Buffer is a view into a shared pool, and its `.buffer` is the whole pool
  const bytes = Uint8Array.from(response);
  if (bytes.length === 0 || bytes.length > MAX_RESPONSE_BYTES) return fail("malformed_token");
  const wanted = Buffer.from(rootImprint(expect.root));
  const parsed = asn1js.fromBER(bytes.buffer);
  const outer = parsed.result;
  if (parsed.offset !== bytes.length || !(outer instanceof asn1js.Sequence)) {
    return fail("malformed_token"); // not BER/DER, bytes after the value, or not a SEQUENCE
  }
  const [statusInfo, tokenBlock, ...extra] = outer.valueBlock.value;

  // 1. the status, read from the INTEGER itself: any value other than 0 or 1 is a refusal with its
  // code (the text is never read out)
  const statusCode =
    statusInfo instanceof asn1js.Sequence &&
    statusInfo.valueBlock.value[0] instanceof asn1js.Integer
      ? integerValue(statusInfo.valueBlock.value[0])
      : undefined;
  if (statusCode === undefined || statusCode < -(2n ** 31n) || statusCode >= 2n ** 31n) {
    return fail("malformed_token");
  }
  if (statusCode !== BigInt(GRANTED) && statusCode !== BigInt(GRANTED_WITH_MODS)) {
    return fail("tsa_refused", Number(statusCode));
  }

  // 2. a token that is a SignedData with exactly one SignerInfo over id-ct-TSTInfo, and nothing else
  if (!(tokenBlock instanceof asn1js.Sequence) || extra.length > 0) return fail("malformed_token");
  const token = new Uint8Array(tokenBlock.valueBeforeDecodeView);
  if (token.length > MAX_TOKEN_BYTES) return fail("malformed_token");
  let signedData: pkijs.SignedData;
  let tstInfo: pkijs.TSTInfo;
  let genTime: Date | undefined;
  try {
    const [type, wrapper] = tokenBlock.valueBlock.value;
    if (
      tokenBlock.valueBlock.value.length !== 2 ||
      !(type instanceof asn1js.ObjectIdentifier) ||
      type.valueBlock.toString() !== SIGNED_DATA_OID ||
      !(wrapper instanceof asn1js.Constructed) ||
      wrapper.valueBlock.value.length !== 1
    ) {
      return fail("malformed_token");
    }
    const inner = wrapper.valueBlock.value[0];
    if (
      !(inner instanceof asn1js.Sequence) ||
      inner.valueBlock.value.length > MAX_SIGNED_DATA_MEMBERS
    ) {
      return fail("malformed_token");
    }
    signedData = new pkijs.SignedData({ schema: inner });
    const eContent = signedData.encapContentInfo.eContent;
    if (
      signedData.signerInfos.length !== 1 ||
      signedData.encapContentInfo.eContentType !== TST_INFO_CONTENT_TYPE ||
      eContent === undefined ||
      eContent.idBlock.isConstructed // a constructed OCTET STRING can hide pieces from the signature
    ) {
      return fail("malformed_token");
    }
    // the TSTInfo is the whole content: nothing before, nothing after, DER version 1
    const content = Uint8Array.from(eContent.valueBlock.valueHexView);
    const tst = asn1js.fromBER(content.buffer);
    const members: asn1js.BaseBlock[] =
      tst.result instanceof asn1js.Sequence ? tst.result.valueBlock.value : [];
    const [version, , , , time] = members;
    if (
      tst.offset !== content.length ||
      !(tst.result instanceof asn1js.Sequence) ||
      !(version instanceof asn1js.Integer) ||
      integerValue(version) !== 1n ||
      !(time instanceof asn1js.GeneralizedTime)
    ) {
      return fail("malformed_token");
    }
    genTime = generalizedTime(Buffer.from(time.valueBlock.valueHexView).toString("latin1"));
    tstInfo = new pkijs.TSTInfo({ schema: tst.result });
  } catch {
    return fail("malformed_token");
  }
  if (genTime === undefined) return fail("malformed_token");

  // 3. the imprint: SHA-256 of the 32 raw bytes of the root
  const imprint = tstInfo.messageImprint;
  if (
    imprint.hashAlgorithm.algorithmId !== SHA256_OID ||
    !wanted.equals(Buffer.from(imprint.hashedMessage.valueBlock.valueHexView))
  ) {
    return fail("imprint_mismatch");
  }

  // 4. the nonce of the request, as a non-negative number (leading zeros are not part of its value)
  const nonce =
    tstInfo.nonce === undefined ? undefined : new Uint8Array(tstInfo.nonce.valueBlock.valueHexView);
  if (
    nonce === undefined ||
    nonce.length === 0 ||
    (nonce[0] ?? 0) >= 0x80 || // negative
    unsignedHex(nonce) !== unsignedHex(expect.nonce)
  ) {
    return fail("nonce_mismatch");
  }

  // 5. the policy, when one is configured
  if (expect.policyOid !== undefined && tstInfo.policy !== expect.policyOid) {
    return fail("policy_mismatch");
  }

  // 6. genTime within 10 minutes of the clock passed in, and not before the batch was built; a
  // clock or a built_at that is not a date can never pass
  const skew = Math.abs(genTime.getTime() - expect.now.getTime());
  if (
    !(skew <= MAX_CLOCK_SKEW_MS) || // also false for NaN
    !(genTime.getTime() >= expect.builtAt.getTime())
  ) {
    return fail("time_out_of_range");
  }

  return { ok: true, answer: { token, signedData, tstInfo, genTime } };
}
