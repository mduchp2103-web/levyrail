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
  const asn = asn1js.fromBER(der.slice().buffer);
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
    expect(result.answer.signedData.signerInfos).toHaveLength(1);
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
        valueHex: Uint8Array.from([0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x89]).buffer,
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
    expect(reason(GRANTED, { builtAt: new Date(GEN.getTime() + 1) })).toBe("time_out_of_range");
    expect(reason(GRANTED, { builtAt: GEN })).toBe("ok");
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
