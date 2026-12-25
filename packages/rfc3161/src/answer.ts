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
const GRANTED = 0n;
const GRANTED_WITH_MODS = 1n;
/** RFC 5652 §5.1: a SignedData over a content type other than id-data has version 3. */
const SIGNED_DATA_VERSION = 3n;
/** `GeneralizedTime` in DER (RFC 3161 §2.4.2): UTC, with an optional fraction. */
const GENERALIZED_TIME = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d{1,9}))?Z$/;
/**
 * Resource limits of the parser. asn1js also counts the nesting inside OCTET STRINGs (the signed
 * attributes, the certificates): a real answer with an ESS `issuerSerial` is 18 deep, a plain one 12.
 */
const PARSE_LIMITS = { maxDepth: 32, maxNodes: 4000 } as const;

export interface AnswerExpectation {
  root: Uint8Array;
  nonce: Uint8Array;
  policyOid?: string;
  /** The batch's `built_at`: the token must not be older (compared in whole seconds, as a token's genTime is). */
  builtAt: Date;
  /** The worker's clock at receipt, passed in. */
  now: Date;
}

/** What checks 1–6 of ADR-035 §3.3 leave for the checks of the signature (7–8). */
export interface ParsedAnswer {
  /** The `TimeStampToken` DER (the CMS `ContentInfo`), exactly the bytes the authority sent. */
  token: Uint8Array;
  /** The one SignerInfo, read member by member (never through a library's schema, so each check has its own reason). */
  signerInfo: SignerInfoParts;
  /** The digest algorithm OIDs the SignedData declares (RFC 5652 §5.1); the signer's must be among them. */
  digestAlgorithms: string[];
  /** The encapsulated `TSTInfo` DER exactly as signed (check 7.4 hashes these bytes, never a re-encoding). */
  tstInfoDer: Uint8Array;
  /** The certificates of the token, each as the DER the authority sent (a hash of it must match). */
  certificates: Uint8Array[];
  /** The `signedAttrs` `[0]` of the one SignerInfo as sent, or `undefined` when it has none. */
  signedAttributes: Uint8Array | undefined;
  tstInfo: pkijs.TSTInfo;
  genTime: Date;
  /** `genTime` as the token writes it (`YYYYMMDDHHMMSS[.f]Z`), every fraction digit kept. */
  genTimeText: string;
}

export type AnswerCheck =
  { ok: true; answer: ParsedAnswer } | { ok: false; reason: TsaRejectReason; status?: number };

const fail = (reason: TsaRejectReason, status?: number): AnswerCheck =>
  status === undefined ? { ok: false, reason } : { ok: false, reason, status };

/** The value of a DER INTEGER: two's complement, big-endian (DER parsing refuses an empty one). */
function integerValue(block: asn1js.Integer): bigint {
  const bytes = new Uint8Array(block.valueBlock.valueHexView);
  return BigInt.asIntN(8 * bytes.length, BigInt(`0x0${Buffer.from(bytes).toString("hex")}`));
}

/** The value of unsigned big-endian bytes (a nonce): leading zeros are not part of its value. */
function unsignedValue(bytes: Uint8Array): bigint {
  return BigInt(`0x0${Buffer.from(bytes).toString("hex")}`);
}

/** A constructed block of the context class with this tag number (`[n]`). */
function isContext(block: asn1js.BaseBlock | undefined, tag: number): block is asn1js.Constructed {
  return (
    block instanceof asn1js.Constructed &&
    block.idBlock.tagClass === 3 &&
    block.idBlock.tagNumber === tag &&
    block.idBlock.isConstructed
  );
}

/** The members of a block that has any, else none. */
function membersOf(block: asn1js.BaseBlock | undefined): asn1js.BaseBlock[] {
  return block instanceof asn1js.Constructed ? block.valueBlock.value : [];
}

/**
 * The instant of a DER `GeneralizedTime`, read from the text itself (never from a library's date
 * conversion): `YYYYMMDDHHMMSS[.f]Z` with a real calendar date and time of day. A text without the
 * `Z`, with a leap second, an impossible date or an exponent is not a time: `undefined`. A fraction is
 * truncated, not rounded, to milliseconds; one of more than 9 digits is refused.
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
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millis));
  const same =
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return same && year >= 1970 && hour <= 23 && minute <= 59 && second <= 59 ? date : undefined;
}

/** `PKIStatusInfo`: status INTEGER, then an optional PKIFreeText SEQUENCE and an optional BIT STRING. */
function statusOf(info: asn1js.BaseBlock | undefined): bigint | undefined {
  const [status, first, second, ...extra] = membersOf(info);
  const textThenBits =
    first === undefined ||
    (first instanceof asn1js.Sequence &&
      (second === undefined || second instanceof asn1js.BitString)) ||
    (first instanceof asn1js.BitString && second === undefined);
  return info instanceof asn1js.Sequence &&
    status instanceof asn1js.Integer &&
    status.idBlock.tagNumber === 2 && // an ENUMERATED is a subclass of INTEGER to asn1js, not a status
    textThenBits &&
    extra.length === 0
    ? integerValue(status)
    : undefined;
}

/** `SignerInfo` (RFC 5652 §5.3) down to what checks 7.1–7.6 read. */
export interface SignerInfoParts {
  /** `IssuerAndSerialNumber` (the issuer as DER, the serial as hex), or a `SubjectKeyIdentifier`. */
  sid:
    | { kind: "issuerSerial"; issuer: Uint8Array; serialHex: string }
    | { kind: "keyId"; keyId: Uint8Array };
  digestAlgorithm: string;
  /** The signed attributes (`type`, and its values), or `undefined` when the SignerInfo has none. */
  attributes: Array<{ type: string; values: asn1js.BaseBlock[] }> | undefined;
  signatureAlgorithm: string;
  signature: Uint8Array;
}

interface SignedDataParts {
  signerInfo: SignerInfoParts;
  digestAlgorithms: string[];
  content: Uint8Array;
  certificates: Uint8Array[];
  signedAttributes: Uint8Array | undefined;
}

const oidOf = (block: asn1js.BaseBlock | undefined): string | undefined =>
  block instanceof asn1js.ObjectIdentifier ? block.valueBlock.toString() : undefined;

/**
 * The OID of an `AlgorithmIdentifier`, which is `SEQUENCE { OID }` or `SEQUENCE { OID, NULL }` and nothing
 * else: its parameters are not under the signature, so anything but an absent or NULL one would let a
 * stored token be altered and still pass (a DSS validator or `openssl ts -verify` may refuse it later).
 */
function algorithmOf(block: asn1js.BaseBlock | undefined): string | undefined {
  if (!(block instanceof asn1js.Sequence)) return undefined;
  const [oid, parameters, ...extra] = block.valueBlock.value;
  const shaped =
    extra.length === 0 &&
    (parameters === undefined ||
      (parameters instanceof asn1js.Null && parameters.lenBlock.length === 0));
  return shaped ? oidOf(oid) : undefined;
}

const ECDSA_SIGNATURE = /^1\.2\.840\.10045\.4\.3\.\d+$/;
const RSA_PKCS1_SIGNATURE = /^1\.2\.840\.113549\.1\.1\.(1|11|12|13)$/;

/**
 * A signature algorithm. The ones this module can verify have one shape each: ECDSA has no parameters
 * (RFC 5758), RSA PKCS#1 has a NULL (RFC 4055). Any other algorithm (RSASSA-PSS has parameters of its
 * own) is passed on by its OID and is refused as `bad_signature` at 7.6, so nothing is stored.
 */
function signatureAlgorithmOf(block: asn1js.BaseBlock | undefined): string | undefined {
  if (!(block instanceof asn1js.Sequence)) return undefined;
  const oid = oidOf(block.valueBlock.value[0]);
  if (oid === undefined) return undefined;
  const parameters = block.valueBlock.value.length - 1;
  if (ECDSA_SIGNATURE.test(oid)) return parameters === 0 ? oid : undefined;
  if (RSA_PKCS1_SIGNATURE.test(oid)) return parameters === 1 ? algorithmOf(block) : undefined;
  return oid;
}

function parseSignerInfo(block: asn1js.BaseBlock | undefined): SignerInfoParts | undefined {
  const [version, sid, digest, ...rest] = membersOf(block);
  const attributesBlock = isContext(rest[0], 0) ? rest.shift() : undefined;
  const [signatureAlgorithm, signature, unsigned, ...extra] = rest;
  const digestAlgorithm = algorithmOf(digest);
  const signatureOid = signatureAlgorithmOf(signatureAlgorithm);
  if (
    !(block instanceof asn1js.Sequence) ||
    !(version instanceof asn1js.Integer) ||
    version.idBlock.tagNumber !== 2 || // an ENUMERATED is a subclass of INTEGER to asn1js
    digestAlgorithm === undefined ||
    signatureOid === undefined ||
    !(signature instanceof asn1js.OctetString) ||
    signature.idBlock.isConstructed ||
    !(unsigned === undefined || isContext(unsigned, 1)) ||
    extra.length > 0
  ) {
    return undefined;
  }
  let identifier: SignerInfoParts["sid"] | undefined;
  if (sid instanceof asn1js.Sequence) {
    const [issuer, serial, ...more] = sid.valueBlock.value;
    if (
      issuer instanceof asn1js.Sequence &&
      serial instanceof asn1js.Integer &&
      serial.idBlock.tagNumber === 2 &&
      version.valueBlock.valueHexView.length === 1 &&
      version.valueBlock.valueHexView[0] === 1 && // RFC 5652 §5.3: 1 with issuerAndSerialNumber
      more.length === 0
    ) {
      const hex = Buffer.from(serial.valueBlock.valueHexView).toString("hex");
      identifier = {
        kind: "issuerSerial",
        issuer: new Uint8Array(issuer.valueBeforeDecodeView),
        serialHex: hex.replace(/^(00)+(?=.)/, ""),
      };
    }
  } else if (
    sid instanceof asn1js.Primitive &&
    sid.idBlock.tagClass === 3 &&
    sid.idBlock.tagNumber === 0 &&
    version.valueBlock.valueHexView.length === 1 &&
    version.valueBlock.valueHexView[0] === 3 // 3 with a subjectKeyIdentifier
  ) {
    identifier = { kind: "keyId", keyId: new Uint8Array(sid.valueBlock.valueHexView) };
  }
  let attributes: SignerInfoParts["attributes"];
  if (attributesBlock !== undefined) {
    attributes = [];
    for (const entry of membersOf(attributesBlock)) {
      const [type, values, ...more] = membersOf(entry);
      const oid = oidOf(type);
      if (
        !(entry instanceof asn1js.Sequence) ||
        oid === undefined ||
        !(values instanceof asn1js.Set) ||
        more.length > 0
      ) {
        return undefined;
      }
      attributes.push({ type: oid, values: values.valueBlock.value });
    }
  }
  return identifier === undefined
    ? undefined
    : {
        sid: identifier,
        digestAlgorithm,
        attributes,
        signatureAlgorithm: signatureOid,
        signature: new Uint8Array(signature.valueBlock.valueHexView),
      };
}

function signedDataContent(inner: asn1js.BaseBlock | undefined): SignedDataParts | undefined {
  if (!(inner instanceof asn1js.Sequence)) return undefined;
  const members = inner.valueBlock.value;
  const [version, digests, encap, ...rest] = members;
  const signers = rest.pop();
  // `crls [1]` without `certificates [0]` is allowed by RFC 5652 but refused here: a TSA answer carries its certificates
  const ordered = rest.every((block, index) => isContext(block, index)) && rest.length <= 2;
  const [type, wrapper, ...encapExtra] = membersOf(encap);
  const [content, ...wrapperExtra] = membersOf(wrapper);
  if (
    !(version instanceof asn1js.Integer) ||
    version.idBlock.tagNumber !== 2 ||
    integerValue(version) !== SIGNED_DATA_VERSION ||
    !(digests instanceof asn1js.Set) ||
    !(encap instanceof asn1js.Sequence) ||
    !ordered ||
    !(signers instanceof asn1js.Set) ||
    signers.valueBlock.value.length !== 1 || // exactly one SignerInfo
    !(type instanceof asn1js.ObjectIdentifier) ||
    type.valueBlock.toString() !== TST_INFO_CONTENT_TYPE ||
    !isContext(wrapper, 0) ||
    encapExtra.length > 0 ||
    wrapperExtra.length > 0 ||
    !(content instanceof asn1js.OctetString) ||
    content.idBlock.isConstructed // a constructed OCTET STRING can hide pieces from the signature
  ) {
    return undefined;
  }
  const raw = (block: asn1js.BaseBlock): Uint8Array => new Uint8Array(block.valueBeforeDecodeView);
  const certificates = isContext(rest[0], 0) ? rest[0].valueBlock.value.map(raw) : [];
  const signerMembers = membersOf(signers.valueBlock.value[0]);
  const attributes = signerMembers.find((block) => isContext(block, 0));
  const signerInfo = parseSignerInfo(signers.valueBlock.value[0]);
  if (signerInfo === undefined) return undefined;
  return {
    signerInfo,
    digestAlgorithms: digests.valueBlock.value.map((entry) => algorithmOf(entry) ?? ""),
    content: Uint8Array.from(content.valueBlock.valueHexView),
    certificates,
    signedAttributes: attributes === undefined ? undefined : raw(attributes),
  };
}

/** A `TSTInfo` (RFC 3161 §2.4.2) read member by member, in order, with nothing unknown or critical. */
function tstInfoShape(tst: asn1js.BaseBlock): { time: Date; text: string } | undefined {
  const [version, policy, imprint, serial, time, ...optional] = membersOf(tst);
  const [algorithm, hash, ...imprintExtra] = membersOf(imprint);
  const [algorithmId, parameters, ...algorithmExtra] = membersOf(algorithm);
  if (
    !(tst instanceof asn1js.Sequence) ||
    !(version instanceof asn1js.Integer) ||
    integerValue(version) !== 1n ||
    !(policy instanceof asn1js.ObjectIdentifier) ||
    !(imprint instanceof asn1js.Sequence) ||
    !(algorithm instanceof asn1js.Sequence) ||
    !(algorithmId instanceof asn1js.ObjectIdentifier) ||
    !(parameters === undefined || parameters instanceof asn1js.Null) ||
    algorithmExtra.length > 0 ||
    !(hash instanceof asn1js.OctetString) ||
    imprintExtra.length > 0 ||
    !(serial instanceof asn1js.Integer) ||
    serial.valueBlock.valueHexView.length === 0 ||
    !(time instanceof asn1js.GeneralizedTime)
  ) {
    return undefined;
  }
  const genTimeText = Buffer.from(time.valueBlock.valueHexView).toString("latin1");
  const genTime = generalizedTime(genTimeText);
  // accuracy, ordering, nonce, tsa [0], extensions [1]: each at most once, in this order
  let next = 0;
  if (optional[next] instanceof asn1js.Sequence) next += 1;
  if (optional[next] instanceof asn1js.Boolean) next += 1;
  if (optional[next] instanceof asn1js.Integer) next += 1;
  if (isContext(optional[next], 0)) next += 1;
  const extensions = optional[next];
  if (isContext(extensions, 1)) {
    next += 1;
    for (const extension of extensions.valueBlock.value) {
      const parts = membersOf(extension);
      const [id, second] = parts;
      const flagged = second instanceof asn1js.Boolean;
      // no extension is known to this module, so a critical one is refused (RFC 3161 §2.4.2)
      if (
        !(id instanceof asn1js.ObjectIdentifier) ||
        (flagged && second.valueBlock.value) ||
        parts.length !== (flagged ? 3 : 2) ||
        !(parts[parts.length - 1] instanceof asn1js.OctetString)
      ) {
        return undefined;
      }
    }
  }
  return next === optional.length && genTime !== undefined
    ? { time: genTime, text: genTimeText }
    : undefined;
}

/**
 * Checks 1–6 of ADR-035 §3.3, in that order, on the whole `TimeStampResp`: the status, the shape of
 * the token, the imprint, the nonce, the policy and `genTime`. It does not look at the signature, the
 * certificate or the trust anchors (7–8): an answer that passes here is NOT yet fit to store.
 * The answer must be strict DER (a TSA signs DER, and BER leniency would let a malformed token
 * through); whatever cannot be read is `malformed_token`, and it never throws. A `root` that is not 32
 * bytes is the caller's error and throws a `RangeError`, as `buildTimestampRequest` does.
 */
export function checkAnswerStructure(response: Uint8Array, expect: AnswerExpectation): AnswerCheck {
  const wanted = Buffer.from(rootImprint(expect.root));
  // an own copy: a Node Buffer is a view into a shared pool, and its `.buffer` is the whole pool
  const bytes = Uint8Array.from(response);
  if (bytes.length === 0 || bytes.length > MAX_RESPONSE_BYTES) return fail("malformed_token");
  try {
    const parsed = asn1js.fromDER(bytes.buffer, PARSE_LIMITS);
    const outer = parsed.result;
    if (parsed.offset !== bytes.length || !(outer instanceof asn1js.Sequence)) {
      return fail("malformed_token");
    }
    const [statusInfo, tokenBlock, ...extra] = outer.valueBlock.value;

    // 1. the status, read from the INTEGER itself: any value other than 0 or 1 is a refusal with
    // its code (the text is never read out)
    const status = statusOf(statusInfo);
    if (status === undefined || status < -(2n ** 31n) || status >= 2n ** 31n) {
      return fail("malformed_token");
    }
    if (status !== GRANTED && status !== GRANTED_WITH_MODS)
      return fail("tsa_refused", Number(status));

    // 2. a token that is a SignedData with exactly one SignerInfo over id-ct-TSTInfo, and nothing else
    const [type, wrapper, ...tokenExtra] = membersOf(tokenBlock);
    const inner = membersOf(wrapper)[0];
    if (
      !(tokenBlock instanceof asn1js.Sequence) ||
      extra.length > 0 ||
      tokenExtra.length > 0 ||
      !(type instanceof asn1js.ObjectIdentifier) ||
      type.valueBlock.toString() !== SIGNED_DATA_OID ||
      !isContext(wrapper, 0) ||
      wrapper.valueBlock.value.length !== 1
    ) {
      return fail("malformed_token");
    }
    const token = new Uint8Array(tokenBlock.valueBeforeDecodeView);
    const parts = signedDataContent(inner);
    if (token.length > MAX_TOKEN_BYTES || parts === undefined) return fail("malformed_token");
    const { content } = parts;
    // the TSTInfo is the whole content: nothing before, nothing after
    const tst = asn1js.fromDER(content.buffer, PARSE_LIMITS);
    const shape = tst.offset === content.length ? tstInfoShape(tst.result) : undefined;
    if (shape === undefined) return fail("malformed_token");
    const tstInfo = new pkijs.TSTInfo({ schema: tst.result });
    const genTime = shape.time;

    // 3. the imprint: SHA-256 of the 32 raw bytes of the root
    const imprint = tstInfo.messageImprint;
    if (
      imprint.hashAlgorithm.algorithmId !== SHA256_OID ||
      !wanted.equals(Buffer.from(imprint.hashedMessage.valueBlock.valueHexView))
    ) {
      return fail("imprint_mismatch");
    }

    // 4. the nonce of the request, as a non-negative number (leading zeros are not part of its value)
    if (
      tstInfo.nonce === undefined ||
      integerValue(tstInfo.nonce) !== unsignedValue(expect.nonce) // also false for a negative INTEGER
    ) {
      return fail("nonce_mismatch");
    }

    // 5. the policy, when one is configured
    if (expect.policyOid !== undefined && tstInfo.policy !== expect.policyOid) {
      return fail("policy_mismatch");
    }

    // 6. genTime within 10 minutes of the clock passed in, and not before the batch was built, at the
    // precision of a token (whole seconds: an authority stamps a batch built in the same second); a
    // clock or a built_at that is not a date can never pass
    const skew = Math.abs(genTime.getTime() - expect.now.getTime());
    // a token that gives a fraction of a second is compared exactly
    const wholeSeconds = genTime.getTime() % 1000 === 0;
    const builtFloor = wholeSeconds
      ? Math.floor(expect.builtAt.getTime() / 1000) * 1000
      : expect.builtAt.getTime();
    if (!(skew <= MAX_CLOCK_SKEW_MS) || !(genTime.getTime() >= builtFloor)) {
      return fail("time_out_of_range");
    }

    return {
      ok: true,
      answer: {
        token,
        signerInfo: parts.signerInfo,
        digestAlgorithms: parts.digestAlgorithms,
        tstInfoDer: content,
        certificates: parts.certificates,
        signedAttributes: parts.signedAttributes,
        tstInfo,
        genTime,
        genTimeText: shape.text,
      },
    };
  } catch {
    return fail("malformed_token");
  }
}
