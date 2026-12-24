import { createHash } from "node:crypto";
import * as asn1js from "asn1js";

/** id-sha256, 2.16.840.1.101.3.4.2.1 (ADR-035 §3.1). */
const SHA256_OID = "2.16.840.1.101.3.4.2.1";
/**
 * A dotted OID: at least two arcs, none with a leading zero, each at most 9 digits (a longer arc is
 * refused, which fails closed), the first arc 0, 1 or 2.
 */
const OID_PATTERN = /^[0-2](\.(0|[1-9][0-9]{0,8})){1,19}$/;

/** X.690 §8.19.4: under the roots 0 and 1 the second arc is at most 39; no encoding exists otherwise. */
function isEncodableOid(oid: string): boolean {
  if (!OID_PATTERN.test(oid)) return false;
  const [first, second] = oid.split(".").map(Number) as [number, number];
  return first === 2 || second <= 39;
}

export interface TimestampRequestInput {
  /** The day's root, exactly 32 bytes. The stamped message is these raw bytes (ADR-035 §3.1). */
  root: Uint8Array;
  /** 64 random bits from the caller's CSPRNG, fresh per attempt: exactly 8 bytes. */
  nonce: Uint8Array;
  /** `LEVYRAIL_TSA_POLICY_OID`, only when the authority requires one for its qualified service. */
  policyOid?: string;
}

/** The SHA-256 of the 32-byte root: the `messageImprint` of the request and of the answer. */
export function rootImprint(root: Uint8Array): Uint8Array {
  if (root.length !== 32) {
    throw new RangeError("root must be exactly 32 bytes");
  }
  return new Uint8Array(createHash("sha256").update(root).digest());
}

/** A non-negative INTEGER in DER form: minimal length, a leading 0x00 when the top bit is set. */
function unsignedInteger(bytes: Uint8Array): asn1js.Integer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  const body = bytes.subarray(start);
  // the caller passes 8 bytes, so `body` is never empty; the top bit decides the padding byte
  const pad = (body[0] as number) >> 7;
  const value = new Uint8Array(body.length + pad);
  value.set(body, pad);
  return new asn1js.Integer({ isHexOnly: true, valueHex: value.buffer });
}

/**
 * The DER `TimeStampReq` of ADR-035 §3.2: version 1, the imprint of the root, `reqPolicy` only when
 * given, the nonce, `certReq` TRUE, no extensions. Throws a `RangeError` (never echoing the input) for
 * a root that is not 32 bytes, a nonce that is not 8 bytes or a policy that is not a dotted OID.
 */
export function buildTimestampRequest(input: TimestampRequestInput): Uint8Array {
  if (input.nonce.length !== 8) {
    throw new RangeError("nonce must be exactly 8 bytes");
  }
  if (input.policyOid !== undefined && !isEncodableOid(input.policyOid)) {
    throw new RangeError("policyOid must be a dotted object identifier");
  }
  const imprint = rootImprint(input.root);
  const members: asn1js.BaseBlock[] = [
    new asn1js.Integer({ value: 1 }),
    new asn1js.Sequence({
      value: [
        new asn1js.Sequence({
          value: [new asn1js.ObjectIdentifier({ value: SHA256_OID }), new asn1js.Null()],
        }),
        new asn1js.OctetString({ valueHex: imprint.buffer as ArrayBuffer }),
      ],
    }),
  ];
  if (input.policyOid !== undefined) {
    members.push(new asn1js.ObjectIdentifier({ value: input.policyOid }));
  }
  members.push(unsignedInteger(input.nonce), new asn1js.Boolean({ value: true }));
  return new Uint8Array(new asn1js.Sequence({ value: members }).toBER(false));
}
