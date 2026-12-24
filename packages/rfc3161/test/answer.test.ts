import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as asn1js from "asn1js";
import * as pkijs from "pkijs";
import { describe, expect, it } from "vitest";
import { checkAnswerStructure, type AnswerExpectation } from "../src/answer.js";

// The vectors come from `test/vectors/generate.sh`: ONE granted answer of a throw-away OpenSSL time
// stamping unit to a request built by this package. The mutated cases below are derived from it.
const dir = join(import.meta.dirname, "vectors");
const vectors = JSON.parse(readFileSync(join(dir, "vectors.json"), "utf8")) as Record<
  string,
  string
>;
const GRANTED = new Uint8Array(readFileSync(join(dir, "granted.tsr")));
const GEN = new Date(vectors["gen_time"] ?? "");
const bytes = (hex: string | undefined): Uint8Array =>
  Uint8Array.from(Buffer.from(hex ?? "", "hex"));
const MINUTE = 60_000;

const GOOD: AnswerExpectation = {
  root: bytes(vectors["root_hex"]),
  nonce: bytes(vectors["nonce_hex"]),
  policyOid: vectors["policy_oid"] ?? "",
  builtAt: new Date(GEN.getTime() - 5 * MINUTE),
  now: GEN,
};

function parse(der: Uint8Array): {
  resp: pkijs.TimeStampResp;
  signed: pkijs.SignedData;
  tst: pkijs.TSTInfo;
} {
  const asn = asn1js.fromDER(der.slice().buffer);
  const resp = new pkijs.TimeStampResp({ schema: asn.result });
  const token = resp.timeStampToken;
  if (token === undefined) throw new Error("the vector has no token");
  const signed = new pkijs.SignedData({ schema: token.content });
  const tst = pkijs.TSTInfo.fromBER(
    signed.encapContentInfo.eContent?.getValue() ?? new ArrayBuffer(0),
  );
  return { resp, signed, tst };
}

/** The granted answer with something changed, re-encoded (the signature is not looked at by checks 1–6). */
function mutate(change: (parts: ReturnType<typeof parse>) => void): Uint8Array {
  const parts = parse(GRANTED);
  change(parts);
  const { resp, signed, tst } = parts;
  signed.encapContentInfo.eContent = new asn1js.OctetString({ valueHex: tst.toSchema().toBER() });
  resp.timeStampToken = new pkijs.ContentInfo({
    contentType: pkijs.ContentInfo.SIGNED_DATA,
    content: signed.toSchema(true),
  });
  return new Uint8Array(resp.toSchema().toBER());
}

const STATUS = [
  pkijs.PKIStatus.granted,
  pkijs.PKIStatus.grantedWithMods,
  pkijs.PKIStatus.rejection,
  pkijs.PKIStatus.waiting,
  pkijs.PKIStatus.revocationWarning,
  pkijs.PKIStatus.revocationNotification,
];

const withStatus = (status: number, keepToken: boolean): Uint8Array => {
  const { resp } = parse(GRANTED);
  return new Uint8Array(
    new pkijs.TimeStampResp({
      status: new pkijs.PKIStatusInfo({ status: STATUS[status] ?? pkijs.PKIStatus.rejection }),
      ...(keepToken && resp.timeStampToken !== undefined
        ? { timeStampToken: resp.timeStampToken }
        : {}),
    })
      .toSchema()
      .toBER(),
  );
};

const reason = (response: Uint8Array, expect: Partial<AnswerExpectation> = {}): string => {
  const result = checkAnswerStructure(response, { ...GOOD, ...expect });
  return result.ok ? "ok" : result.reason;
};

describe("checkAnswerStructure: the granted answer of the test authority (ADR-035 §3.3 1–6)", () => {
  it("passes, and hands over the token exactly as sent, its genTime and its parsed parts", () => {
    const result = checkAnswerStructure(GRANTED, GOOD);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.answer.genTime.toISOString().slice(0, 19)).toBe(GEN.toISOString().slice(0, 19));
    // the token is the second member of the answer, byte for byte, not a re-encoding
    expect(
      Buffer.from(result.answer.token).equals(
        Buffer.from(GRANTED.subarray(GRANTED.length - result.answer.token.length)),
      ),
    ).toBe(true);
    expect(result.answer.signerInfo.digestAlgorithm).toBe("2.16.840.1.101.3.4.2.1");
    expect(result.answer.tstInfo.policy).toBe(vectors["policy_oid"]);
  });

  it("does not need a policy when none is configured", () => {
    const withoutPolicy: AnswerExpectation = {
      root: GOOD.root,
      nonce: GOOD.nonce,
      builtAt: GOOD.builtAt,
      now: GOOD.now,
    };
    expect(checkAnswerStructure(GRANTED, withoutPolicy).ok).toBe(true);
  });
});

describe("1. the status", () => {
  it.each([2, 3, 4, 5])("status %i is tsa_refused with its code, and no text", (status) => {
    const result = checkAnswerStructure(withStatus(status, false), GOOD);
    expect(result).toEqual({ ok: false, reason: "tsa_refused", status });
  });

  it("a refusal that still carries a token is refused all the same", () => {
    expect(reason(withStatus(2, true))).toBe("tsa_refused");
  });

  it("grantedWithMods (1) is accepted when the rest passes", () => {
    expect(reason(withStatus(1, true))).toBe("ok");
  });

  it("granted (0) with no token is malformed_token", () => {
    expect(reason(withStatus(0, false))).toBe("malformed_token");
  });
});

describe("2. the shape of the token", () => {
  it("empty, truncated, padded, random and wrong-typed answers are malformed_token and never throw", () => {
    const cases: Uint8Array[] = [
      new Uint8Array(0),
      GRANTED.subarray(0, GRANTED.length - 1),
      GRANTED.subarray(0, 40),
      Uint8Array.from([...GRANTED, 0]), // a byte after the value
      Uint8Array.from({ length: 200 }, (_, i) => (i * 37 + 11) & 0xff),
      Uint8Array.from([0x02, 0x01, 0x00]), // a DER INTEGER, not a SEQUENCE
      Uint8Array.from([0x30, 0x03, 0x02, 0x01, 0x00]), // a SEQUENCE that is no TimeStampResp
    ];
    for (const response of cases) expect(reason(response)).toBe("malformed_token");
  });

  it("an answer over 64 KiB is malformed_token before it is read", () => {
    expect(reason(new Uint8Array(64 * 1024 + 1))).toBe("malformed_token");
  });

  it("two SignerInfos are malformed_token", () => {
    const answer = mutate(({ signed }) => {
      signed.signerInfos = [...signed.signerInfos, ...signed.signerInfos];
    });
    expect(reason(answer)).toBe("malformed_token");
  });

  it("no SignerInfo is malformed_token", () => {
    expect(
      reason(
        mutate(({ signed }) => {
          signed.signerInfos = [];
        }),
      ),
    ).toBe("malformed_token");
  });

  it("a content type other than id-ct-TSTInfo is malformed_token", () => {
    const answer = mutate(({ signed }) => {
      signed.encapContentInfo.eContentType = "1.2.840.113549.1.7.1";
    });
    expect(reason(answer)).toBe("malformed_token");
  });

  it("no encapsulated TSTInfo is malformed_token", () => {
    const { resp, signed } = parse(GRANTED);
    signed.encapContentInfo = new pkijs.EncapsulatedContentInfo({
      eContentType: "1.2.840.113549.1.9.16.1.4",
    });
    resp.timeStampToken = new pkijs.ContentInfo({
      contentType: pkijs.ContentInfo.SIGNED_DATA,
      content: signed.toSchema(true),
    });
    expect(reason(new Uint8Array(resp.toSchema().toBER()))).toBe("malformed_token");
  });

  it("an encapsulated content that is no TSTInfo is malformed_token", () => {
    const { resp, signed } = parse(GRANTED);
    signed.encapContentInfo.eContent = new asn1js.OctetString({
      valueHex: Uint8Array.from([0x04, 0x00]).buffer,
    });
    resp.timeStampToken = new pkijs.ContentInfo({
      contentType: pkijs.ContentInfo.SIGNED_DATA,
      content: signed.toSchema(true),
    });
    expect(reason(new Uint8Array(resp.toSchema().toBER()))).toBe("malformed_token");
  });

  it("a token over 16 KiB is malformed_token", () => {
    const answer = mutate(({ signed }) => {
      const [signer] = signed.signerInfos;
      if (signer === undefined) throw new Error("no signer");
      signer.unsignedAttrs = new pkijs.SignedAndUnsignedAttributes({
        type: 1,
        attributes: [
          new pkijs.Attribute({
            type: "1.3.6.1.4.1.99999.9",
            values: [new asn1js.OctetString({ valueHex: new Uint8Array(17 * 1024).buffer })],
          }),
        ],
      });
    });
    expect(answer.length).toBeLessThan(64 * 1024);
    expect(reason(answer)).toBe("malformed_token");
  });
});

describe("3. the imprint", () => {
  it("another root is imprint_mismatch", () => {
    const other = GOOD.root.slice();
    other[0] = 0xff;
    expect(reason(GRANTED, { root: other })).toBe("imprint_mismatch");
  });

  it("the root itself used as the imprint (not its hash) is imprint_mismatch", () => {
    const answer = mutate(({ tst }) => {
      tst.messageImprint.hashedMessage = new asn1js.OctetString({
        valueHex: GOOD.root.slice().buffer,
      });
    });
    expect(reason(answer)).toBe("imprint_mismatch");
  });

  it("an imprint of another algorithm is imprint_mismatch", () => {
    const answer = mutate(({ tst }) => {
      tst.messageImprint.hashAlgorithm = new pkijs.AlgorithmIdentifier({
        algorithmId: "1.3.14.3.2.26",
      });
    });
    expect(reason(answer)).toBe("imprint_mismatch");
  });
});

describe("4. the nonce", () => {
  it("another nonce is nonce_mismatch", () => {
    const other = GOOD.nonce.slice();
    other.set([(other[7] ?? 0) ^ 1], 7);
    expect(reason(GRANTED, { nonce: other })).toBe("nonce_mismatch");
  });

  it("an answer with no nonce is nonce_mismatch", () => {
    expect(
      reason(
        mutate(({ tst }) => {
          delete tst.nonce;
        }),
      ),
    ).toBe("nonce_mismatch");
  });

  it("an answer that echoes a longer value of the nonce is nonce_mismatch", () => {
    const answer = mutate(({ tst }) => {
      tst.nonce = new asn1js.Integer({
        isHexOnly: true,
        valueHex: Uint8Array.from([0x01, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]).buffer,
      });
    });
    expect(reason(answer)).toBe("nonce_mismatch");
  });

  it("a nonce with leading zeros is the same number (a request nonce of 0000000000000001 is 1)", () => {
    const answer = mutate(({ tst }) => {
      tst.nonce = new asn1js.Integer({ value: 1 });
    });
    const small = Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(reason(answer, { nonce: small })).toBe("ok");
    expect(reason(answer)).toBe("nonce_mismatch");
  });
});

describe("5. the policy", () => {
  it("another configured policy is policy_mismatch", () => {
    expect(reason(GRANTED, { policyOid: vectors["other_policy_oid"] ?? "" })).toBe(
      "policy_mismatch",
    );
  });
});

describe("6. genTime", () => {
  it("10 minutes either side of the clock passes, one millisecond more does not", () => {
    expect(reason(GRANTED, { now: new Date(GEN.getTime() + 10 * MINUTE) })).toBe("ok");
    expect(reason(GRANTED, { now: new Date(GEN.getTime() - 10 * MINUTE) })).toBe("ok");
    expect(reason(GRANTED, { now: new Date(GEN.getTime() + 10 * MINUTE + 1) })).toBe(
      "time_out_of_range",
    );
    expect(reason(GRANTED, { now: new Date(GEN.getTime() - 10 * MINUTE - 1) })).toBe(
      "time_out_of_range",
    );
    expect(reason(GRANTED, { now: new Date(GEN.getTime() + 11 * MINUTE) })).toBe(
      "time_out_of_range",
    );
  });

  it("a token older than the batch is time_out_of_range, one stamped at its built_at passes", () => {
    expect(reason(GRANTED, { builtAt: new Date(GEN.getTime() + 1000) })).toBe("time_out_of_range");
    expect(reason(GRANTED, { builtAt: GEN })).toBe("ok");
  });

  it("is compared at the precision of a token: a batch built in the same second passes (C13 S1 on this PR)", () => {
    // an authority gives genTime in whole seconds; built_at has milliseconds
    expect(GEN.getTime() % 1000).toBe(0);
    expect(reason(GRANTED, { builtAt: new Date(GEN.getTime() + 1) })).toBe("ok");
    expect(reason(GRANTED, { builtAt: new Date(GEN.getTime() + 500) })).toBe("ok");
    expect(reason(GRANTED, { builtAt: new Date(GEN.getTime() + 999) })).toBe("ok");
    expect(reason(GRANTED, { builtAt: new Date(GEN.getTime() + 1000) })).toBe("time_out_of_range");
  });
});

describe("the order of the checks", () => {
  it("the first failing check gives the reason: a refused status beats a wrong imprint, which beats a wrong nonce", () => {
    const other = GOOD.root.slice();
    other[0] = 0xff;
    const nonce = GOOD.nonce.slice();
    nonce.set([(nonce[0] ?? 0) ^ 1], 0);
    expect(reason(withStatus(2, true), { root: other, nonce })).toBe("tsa_refused");
    expect(reason(GRANTED, { root: other, nonce })).toBe("imprint_mismatch");
    expect(
      reason(GRANTED, {
        nonce,
        policyOid: vectors["other_policy_oid"] ?? "",
        now: new Date(GEN.getTime() + 99 * MINUTE),
      }),
    ).toBe("nonce_mismatch");
    expect(
      reason(GRANTED, {
        policyOid: vectors["other_policy_oid"] ?? "",
        now: new Date(GEN.getTime() + 99 * MINUTE),
      }),
    ).toBe("policy_mismatch");
  });
});

// ---- the findings of the independent review of 95603d23 -------------------------------------

/** The granted answer, read as ASN.1, changed by `edit` (a plain tree edit), and written again. */
function edit(change: (outer: asn1js.Sequence) => void): Uint8Array {
  const outer = sequence(asn1js.fromDER(GRANTED.slice().buffer).result);
  change(outer);
  return new Uint8Array(outer.toBER(false));
}

/** Walks `path` (member indexes) from a block: the block found there. */
function node(from: asn1js.BaseBlock, ...path: number[]): asn1js.BaseBlock {
  let block = from;
  for (const index of path) {
    const next = block instanceof asn1js.Constructed ? block.valueBlock.value[index] : undefined;
    if (next === undefined) throw new Error(`no member ${index}`);
    block = next;
  }
  return block;
}

/** The block at `path`, which must have members. */
function container(from: asn1js.BaseBlock, ...path: number[]): asn1js.Constructed {
  const block = node(from, ...path);
  if (!(block instanceof asn1js.Constructed)) throw new Error("not a constructed block");
  return block;
}

/** The OCTET STRING with the TSTInfo, in the granted answer. */
function octets(from: asn1js.BaseBlock): asn1js.OctetString {
  const block = node(from, ...E_CONTENT);
  if (!(block instanceof asn1js.OctetString)) throw new Error("not an OCTET STRING");
  return block;
}

function sequence(block: asn1js.BaseBlock): asn1js.Sequence {
  if (!(block instanceof asn1js.Sequence)) throw new Error("not a SEQUENCE");
  return block;
}

/** The SignedData's encapsulated TSTInfo OCTET STRING of the granted answer: path inside `edit`. */
const E_CONTENT = [1, 1, 0, 2, 1, 0]; // token, [0], SignedData, encapContentInfo, [0], OCTET STRING

function replaceTst(outer: asn1js.Sequence, change: (tst: asn1js.Sequence) => void): void {
  const tst = sequence(asn1js.fromDER(octets(outer).valueBlock.valueHexView.slice().buffer).result);
  change(tst);
  const parent = container(outer, ...E_CONTENT.slice(0, -1));
  parent.valueBlock.value[0] = new asn1js.OctetString({ valueHex: tst.toBER(false) });
}

describe("a Node Buffer is read like any other bytes (review 1)", () => {
  it("a pooled Buffer, whose .buffer is the whole shared pool, passes", () => {
    // a pool holds a few of these: take until one lies in the middle of the shared pool
    let pooled = Buffer.allocUnsafe(GRANTED.length);
    while (pooled.byteOffset === 0) pooled = Buffer.allocUnsafe(GRANTED.length);
    pooled.set(GRANTED);
    expect(pooled.byteOffset).toBeGreaterThan(0); // really a view into the middle of a pool
    expect(reason(pooled)).toBe("ok");
    expect(reason(Buffer.concat([Buffer.from(GRANTED)]))).toBe("ok");
    expect(reason(readFileSync(join(dir, "granted.tsr")))).toBe("ok");
  });

  it("a root that is not 32 bytes is the caller's error, not an answer's", () => {
    expect(() => checkAnswerStructure(GRANTED, { ...GOOD, root: new Uint8Array(31) })).toThrow(
      RangeError,
    );
  });
});

describe("6. genTime is read from its own text (review 2)", () => {
  const withGenTime = (text: string): Uint8Array =>
    edit((outer) => {
      replaceTst(outer, (tst) => {
        const crafted = Uint8Array.from([0x18, text.length, ...Buffer.from(text, "latin1")]);
        tst.valueBlock.value[4] = asn1js.fromDER(crafted.buffer).result;
      });
    });
  const stamp = GEN.toISOString().replace(/[-:]|\.000/g, ""); // 20261223T231535Z -> without T below
  const base = stamp.replace("T", "").replace("Z", "");

  it("the same text with a DER fraction (no trailing zero) passes and keeps the milliseconds", () => {
    const result = checkAnswerStructure(withGenTime(`${base}.25Z`), GOOD);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.answer.genTime.getTime()).toBe(GEN.getTime() + 250);
  });

  it("a token that gives a fraction of a second is compared with built_at exactly (third review)", () => {
    const answer = withGenTime(`${base}.25Z`);
    const at = (ms: number) => ({ ...GOOD, builtAt: new Date(GEN.getTime() + ms) });
    expect(checkAnswerStructure(answer, at(250)).ok).toBe(true);
    const late = checkAnswerStructure(answer, at(251));
    expect(late.ok === false && late.reason).toBe("time_out_of_range");
  });

  it.each([
    ["an exponent that makes an invalid date", `${base}.1e999Z`],
    ["an exponent that shifts the time", `${base}.2e3Z`],
    ["no Z: a local time", base],
    ["a month 13", `${base.slice(0, 4)}13${base.slice(6)}Z`],
    ["the 30th of February", `${base.slice(0, 4)}0230${base.slice(8)}Z`],
    ["hour 24", `${base.slice(0, 8)}24${base.slice(10)}Z`],
    ["second 60 (leap second)", `${base.slice(0, 12)}60Z`],
    ["second 95", `${base.slice(0, 12)}95Z`],
    ["a fraction with no digits", `${base}.Z`],
    ["a year before 1970", `1969${base.slice(4)}Z`],
  ])("%s is malformed_token", (_name, text) => {
    expect(reason(withGenTime(text))).toBe("malformed_token");
  });

  it("a clock or a built_at that is not a date never passes", () => {
    expect(reason(GRANTED, { now: new Date(Number.NaN) })).toBe("time_out_of_range");
    expect(reason(GRANTED, { builtAt: new Date(Number.NaN) })).toBe("time_out_of_range");
  });
});

describe("2. the token is a SignedData and nothing more (review 3 and should-fix)", () => {
  it("a ContentInfo of another type (id-data, enveloped) is malformed_token", () => {
    for (const oid of ["1.2.840.113549.1.7.1", "1.2.840.113549.1.7.3"]) {
      const answer = edit((outer) => {
        container(outer, 1).valueBlock.value[0] = new asn1js.ObjectIdentifier({ value: oid });
      });
      expect(reason(answer)).toBe("malformed_token");
    }
  });

  it("an extra member of the answer, of the ContentInfo or of its [0] is malformed_token", () => {
    for (const path of [[], [1], [1, 1]]) {
      const answer = edit((outer) => {
        container(outer, ...path).valueBlock.value.push(new asn1js.Null());
      });
      expect(reason(answer)).toBe("malformed_token");
    }
  });

  it("bytes after the TSTInfo, or a second TSTInfo, inside the content are malformed_token", () => {
    for (const extra of [Uint8Array.from([0]), Uint8Array.from([0x30, 0x00])]) {
      const answer = edit((outer) => {
        const own = new Uint8Array(octets(outer).valueBlock.valueHexView);
        container(outer, ...E_CONTENT.slice(0, -1)).valueBlock.value[0] = new asn1js.OctetString({
          valueHex: Uint8Array.from([...own, ...extra]).buffer,
        });
      });
      expect(reason(answer)).toBe("malformed_token");
    }
  });

  it("a constructed content (pieces the signature would not see) is malformed_token", () => {
    const answer = edit((outer) => {
      const own = new Uint8Array(octets(outer).valueBlock.valueHexView);
      container(outer, ...E_CONTENT.slice(0, -1)).valueBlock.value[0] = new asn1js.OctetString({
        isConstructed: true,
        value: [new asn1js.OctetString({ valueHex: own.slice().buffer })],
      });
    });
    expect(reason(answer)).toBe("malformed_token");
  });

  it("a TSTInfo of version 2 is malformed_token", () => {
    const answer = edit((outer) => {
      replaceTst(outer, (tst) => {
        tst.valueBlock.value[0] = new asn1js.Integer({ value: 2 });
      });
    });
    expect(reason(answer)).toBe("malformed_token");
  });

  it("a length in a longer form than needed (BER, not DER) is malformed_token", () => {
    const outer = sequence(asn1js.fromDER(GRANTED.slice().buffer).result);
    const status = new Uint8Array(node(outer, 0).valueBeforeDecodeView);
    const token = new Uint8Array(node(outer, 1).valueBeforeDecodeView);
    // 30 82 hh ll body  ->  30 83 00 hh ll body: the same length in a longer form
    const sloppy = Uint8Array.from([
      0x30,
      0x83,
      0x00,
      token[2] ?? 0,
      token[3] ?? 0,
      ...token.subarray(4),
    ]);
    const inner = status.length + sloppy.length;
    const answer = Uint8Array.from([0x30, 0x82, inner >> 8, inner & 0xff, ...status, ...sloppy]);
    expect(reason(answer)).toBe("malformed_token");
  });

  it("the token cap is 16 KiB exactly: 16384 bytes pass, 16385 do not", () => {
    const tokenOf = (pad: number): Uint8Array =>
      mutate(({ signed }) => {
        const [signer] = signed.signerInfos;
        if (signer === undefined) throw new Error("no signer");
        signer.unsignedAttrs = new pkijs.SignedAndUnsignedAttributes({
          type: 1,
          attributes: [
            new pkijs.Attribute({
              type: "1.3.6.1.4.1.99999.9",
              values: [new asn1js.OctetString({ valueHex: new Uint8Array(pad).buffer })],
            }),
          ],
        });
      });
    const size = (pad: number): number => {
      const outer = sequence(asn1js.fromDER(tokenOf(pad).slice().buffer).result);
      return node(outer, 1).valueBeforeDecodeView.byteLength;
    };
    let low = 0;
    let high = 20_000;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (size(mid) < 16_384) low = mid + 1;
      else high = mid;
    }
    expect(size(low)).toBe(16_384);
    expect(reason(tokenOf(low))).toBe("ok");
    expect(size(low + 1)).toBe(16_385);
    expect(reason(tokenOf(low + 1))).toBe("malformed_token");
  });
});

describe("1. any status other than 0 and 1 is a refusal with its code (should-fix)", () => {
  const withStatusInteger = (integer: asn1js.Integer): Uint8Array =>
    edit((outer) => {
      container(outer, 0).valueBlock.value[0] = integer;
    });
  const int = (hex: string): asn1js.Integer =>
    new asn1js.Integer({
      isHexOnly: true,
      valueHex: Uint8Array.from(Buffer.from(hex, "hex")).buffer,
    });

  it.each([
    ["6", "06", 6],
    ["127", "7f", 127],
    ["256", "0100", 256],
    ["-1", "ff", -1],
    ["the largest 32-bit status", "7fffffff", 2_147_483_647],
    ["the smallest 32-bit status", "80000000", -2_147_483_648],
  ])("status %s is tsa_refused with its code", (_name, hex, code) => {
    expect(checkAnswerStructure(withStatusInteger(int(hex)), GOOD)).toEqual({
      ok: false,
      reason: "tsa_refused",
      status: code,
    });
  });

  it("an empty status INTEGER and one beyond 32 bits are malformed_token", () => {
    expect(reason(withStatusInteger(int("")))).toBe("malformed_token");
    expect(reason(withStatusInteger(int("0080000000")))).toBe("malformed_token");
    expect(reason(withStatusInteger(int("ff7fffffff")))).toBe("malformed_token");
  });

  it("a status that is not an INTEGER is malformed_token", () => {
    const answer = edit((outer) => {
      container(outer, 0).valueBlock.value[0] = new asn1js.Null();
    });
    expect(reason(answer)).toBe("malformed_token");
  });
});

describe("4. the nonce is a non-negative number (should-fix)", () => {
  const nonceBytes = Uint8Array.from([0x91, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]);
  const withNonce = (hex: string): Uint8Array =>
    mutate(({ tst }) => {
      tst.nonce = new asn1js.Integer({
        isHexOnly: true,
        valueHex: Uint8Array.from(Buffer.from(hex, "hex")).buffer,
      });
    });

  it("a padded positive value of the nonce passes, the same bytes as a negative INTEGER do not", () => {
    expect(reason(withNonce("009122334455667788"), { nonce: nonceBytes })).toBe("ok");
    expect(reason(withNonce("9122334455667788"), { nonce: nonceBytes })).toBe("nonce_mismatch");
  });

  it("an empty INTEGER is not 0", () => {
    const zero = new Uint8Array(8);
    expect(reason(withNonce("00"), { nonce: zero })).toBe("ok");
    expect(reason(withNonce(""), { nonce: zero })).not.toBe("ok");
  });
});

// ---- the findings of the second review (c61ff2b7): offsets are those of the committed vector ----

/** The granted answer with one byte changed; the old value is asserted so a new vector fails loudly. */
function withByte(offset: number, was: number, now: number): Uint8Array {
  expect(GRANTED[offset]).toBe(was);
  const copy = GRANTED.slice();
  copy[offset] = now;
  return copy;
}

describe("never throws, and an answer is strict DER (second review)", () => {
  it("the bytes that made asn1js throw are malformed_token", () => {
    expect(reason(Uint8Array.from([0x30, 0x03, 0x18, 0x01, 0x41]))).toBe("malformed_token");
    expect(reason(withByte(399, 0x31, 0x21))).toBe("malformed_token"); // a date in the certificate
  });

  it("changing a byte of the answer never throws (every offset of the structure, then every 11th)", () => {
    for (let offset = 0; offset < GRANTED.length; offset += offset < 400 ? 1 : 11) {
      for (const value of [0x00, 0x30, 0xff]) {
        const copy = GRANTED.slice();
        copy[offset] = value;
        expect(() => checkAnswerStructure(copy, GOOD)).not.toThrow();
      }
    }
  }, 30_000);

  it.each([
    ["a token length that understates its content", 12, GRANTED[12] ?? 0, 0x00],
    ["the [0] length that understates its content", 27, GRANTED[27] ?? 0, 0x00],
    ["an eContent that is a UTF8String", 71, 0x04, 0x0c],
    ["an eContent that is an INTEGER", 71, 0x04, 0x02],
    ["an eContent that is an IA5String", 71, 0x04, 0x16],
    ["a ContentInfo [0] that is a SEQUENCE", 24, 0xa0, 0x30],
    ["a ContentInfo [0] that is a SET", 24, 0xa0, 0x31],
    ["a ContentInfo [0] that is [5]", 24, 0xa0, 0xa5],
    ["a token that is primitive", 9, 0x30, 0x10],
  ])("%s is malformed_token", (_name, offset, was, now) => {
    expect(reason(withByte(offset, was, now))).toBe("malformed_token");
  });

  it("a second SET of SignerInfos, a SignedData of version 99 and extra members are malformed_token", () => {
    const signedData = [1, 1, 0];
    const appended = edit((outer) => {
      const data = container(outer, ...signedData);
      const signers = data.valueBlock.value[data.valueBlock.value.length - 1];
      if (signers !== undefined) data.valueBlock.value.push(signers);
    });
    expect(reason(appended)).toBe("malformed_token");
    const version99 = edit((outer) => {
      container(outer, ...signedData).valueBlock.value[0] = new asn1js.Integer({ value: 99 });
    });
    expect(reason(version99)).toBe("malformed_token");
    for (const path of [[1, 1, 0, 2], [1, 1, 0, 2, 1], [0]]) {
      const answer = edit((outer) => {
        container(outer, ...path).valueBlock.value.push(new asn1js.Null());
      });
      expect(reason(answer)).toBe("malformed_token");
    }
  });
});

describe("the TSTInfo is read member by member (second review)", () => {
  const change = (edit_: (tst: asn1js.Sequence) => void): Uint8Array =>
    edit((outer) => {
      replaceTst(outer, edit_);
    });

  it("extra members of the message imprint, its algorithm or after the extensions are malformed_token", () => {
    expect(
      reason(
        change((tst) => {
          container(tst, 2).valueBlock.value.push(new asn1js.Null());
        }),
      ),
    ).toBe("malformed_token");
    expect(
      reason(
        change((tst) => {
          container(tst, 2, 0).valueBlock.value.push(new asn1js.Null());
        }),
      ),
    ).toBe("malformed_token");
    expect(
      reason(
        change((tst) => {
          tst.valueBlock.value.push(new asn1js.Integer({ value: 5 }));
        }),
      ),
    ).toBe("malformed_token");
  });

  it("an empty serial number is malformed_token", () => {
    const empty = new asn1js.Integer({ isHexOnly: true, valueHex: new ArrayBuffer(0) });
    expect(
      reason(
        change((tst) => {
          tst.valueBlock.value[3] = empty;
        }),
      ),
    ).toBe("malformed_token");
  });

  it("a critical extension is malformed_token, a non-critical one is let through", () => {
    const extension = (critical: boolean): asn1js.Constructed =>
      new asn1js.Constructed({
        idBlock: { tagClass: 3, tagNumber: 1 },
        value: [
          new asn1js.Sequence({
            value: [
              new asn1js.ObjectIdentifier({ value: "1.3.6.1.4.1.99999.7" }),
              ...(critical ? [new asn1js.Boolean({ value: true })] : []),
              new asn1js.OctetString({ valueHex: Uint8Array.from([5, 0]).buffer }),
            ],
          }),
        ],
      });
    const withExtension = (critical: boolean): Uint8Array =>
      change((tst) => {
        tst.valueBlock.value.push(extension(critical));
      });
    expect(reason(withExtension(true))).toBe("malformed_token");
    expect(reason(withExtension(false))).toBe("ok");
  });

  it("the members after genTime are in their order: an ordering flag after the nonce is malformed_token", () => {
    const answer = change((tst) => {
      tst.valueBlock.value.push(new asn1js.Boolean({ value: false }));
    });
    expect(reason(answer)).toBe("malformed_token");
  });
});

describe("the documented limits of a fraction (second review)", () => {
  const stamp = GEN.toISOString()
    .replace(/[-:]|\.000/g, "")
    .replace("T", "")
    .replace("Z", "");
  const at = (text: string): Uint8Array =>
    edit((outer) => {
      replaceTst(outer, (tst) => {
        const crafted = Uint8Array.from([0x18, text.length, ...Buffer.from(text, "latin1")]);
        tst.valueBlock.value[4] = asn1js.fromDER(crafted.buffer).result;
      });
    });

  it("a fraction is cut to milliseconds, never rounded up; ten digits are refused", () => {
    const result = checkAnswerStructure(at(`${stamp}.9999Z`), GOOD);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.answer.genTime.getTime()).toBe(GEN.getTime() + 999);
    expect(reason(at(`${stamp}.1234567891Z`))).toBe("malformed_token");
  });
});

describe("the optional members of a status and of a TSTInfo (second review)", () => {
  const withStatusMembers = (...extra: asn1js.BaseBlock[]): Uint8Array =>
    edit((outer) => {
      container(outer, 0).valueBlock.value.push(...extra);
    });
  const text = (): asn1js.Sequence =>
    new asn1js.Sequence({ value: [new asn1js.Utf8String({ value: "granted" })] });
  const bits = (): asn1js.BitString =>
    new asn1js.BitString({ valueHex: Uint8Array.from([0x00]).buffer });

  it("a status text, a failure info, or both in that order are let through on a granted answer", () => {
    expect(reason(withStatusMembers(text()))).toBe("ok");
    expect(reason(withStatusMembers(bits()))).toBe("ok");
    expect(reason(withStatusMembers(text(), bits()))).toBe("ok");
  });

  it("the failure info before the text, a repeated text and a third member are malformed_token", () => {
    expect(reason(withStatusMembers(bits(), text()))).toBe("malformed_token");
    expect(reason(withStatusMembers(text(), text()))).toBe("malformed_token");
    expect(reason(withStatusMembers(text(), bits(), new asn1js.Null()))).toBe("malformed_token");
    expect(reason(withStatusMembers(new asn1js.Null()))).toBe("malformed_token");
  });

  it("a [0] that does not hold a SignedData SEQUENCE is malformed_token", () => {
    const answer = edit((outer) => {
      container(outer, 1, 1).valueBlock.value[0] = new asn1js.Null();
    });
    expect(reason(answer)).toBe("malformed_token");
  });

  it("an ordering flag of TRUE before the nonce is let through", () => {
    const answer = edit((outer) => {
      replaceTst(outer, (tst) => {
        // members: version, policy, imprint, serial, genTime, [accuracy], nonce, ...: put it before the nonce
        const at = tst.valueBlock.value.findIndex(
          (block, index) => index > 4 && block instanceof asn1js.Integer,
        );
        tst.valueBlock.value.splice(at, 0, new asn1js.Boolean({ value: true }));
      });
    });
    expect(reason(answer)).toBe("ok");
  });
});

describe("depth and the status tag (third review)", () => {
  const CHAIN = new Uint8Array(readFileSync(join(dir, "granted-ess-chain.tsr")));

  it("an answer whose signingCertificate carries issuerSerial (18 levels deep, valid for OpenSSL) passes", () => {
    const result = checkAnswerStructure(CHAIN, GOOD);
    expect(result.ok).toBe(true);
  });

  it("a status written as ENUMERATED instead of INTEGER is malformed_token", () => {
    expect(GRANTED[6]).toBe(0x02);
    const copy = GRANTED.slice();
    copy[6] = 0x0a;
    expect(reason(copy)).toBe("malformed_token");
  });

  it("an answer nested far beyond a real one (more than 32 levels) is malformed_token", () => {
    let inner: Uint8Array = Uint8Array.from([0x05, 0x00]);
    for (let level = 0; level < 40; level += 1) {
      inner = Uint8Array.from([0x30, inner.length, ...inner]);
    }
    expect(reason(Uint8Array.from([0x30, 0x81, inner.length, ...inner]))).toBe("malformed_token");
  });
});

describe("the remaining shapes of an extension and of the imprint algorithm (third review)", () => {
  const withTst = (change: (tst: asn1js.Sequence) => void): Uint8Array =>
    edit((outer) => {
      replaceTst(outer, change);
    });
  const extensions = (...members: asn1js.BaseBlock[]): asn1js.Constructed =>
    new asn1js.Constructed({
      idBlock: { tagClass: 3, tagNumber: 1 },
      value: [
        new asn1js.Sequence({
          value: [new asn1js.ObjectIdentifier({ value: "1.3.6.1.4.1.99999.7" }), ...members],
        }),
      ],
    });
  const octets = (): asn1js.OctetString =>
    new asn1js.OctetString({ valueHex: Uint8Array.from([5, 0]).buffer });

  it("an extension with an extra member or a value that is not an OCTET STRING is malformed_token", () => {
    expect(
      reason(
        withTst((tst) => {
          tst.valueBlock.value.push(extensions(octets(), new asn1js.Null()));
        }),
      ),
    ).toBe("malformed_token");
    expect(
      reason(
        withTst((tst) => {
          tst.valueBlock.value.push(extensions(new asn1js.Null()));
        }),
      ),
    ).toBe("malformed_token");
    expect(
      reason(
        withTst((tst) => {
          tst.valueBlock.value.push(extensions());
        }),
      ),
    ).toBe("malformed_token");
    expect(
      reason(
        withTst((tst) => {
          tst.valueBlock.value.push(extensions(new asn1js.Boolean({ value: false }), octets()));
        }),
      ),
    ).toBe("ok");
  });

  it("imprint algorithm parameters that are not NULL are malformed_token", () => {
    expect(
      reason(
        withTst((tst) => {
          container(tst, 2, 0).valueBlock.value[1] = new asn1js.Integer({ value: 1 });
        }),
      ),
    ).toBe("malformed_token");
  });
});
