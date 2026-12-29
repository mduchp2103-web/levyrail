// `genTimeText`: the token's GeneralizedTime as it is written, for a caller that must store every
// fraction digit (ADR-035 §3.4; the database keeps microseconds, a Date only milliseconds).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as asn1js from "asn1js";
import { describe, expect, it } from "vitest";
import { checkAnswerStructure, type AnswerExpectation } from "../src/answer.js";
import { checkTimestampResponse } from "../src/check.js";

const dir = join(import.meta.dirname, "vectors");
const vectors = JSON.parse(readFileSync(join(dir, "vectors.json"), "utf8")) as Record<string, string>; // prettier-ignore
const GRANTED = new Uint8Array(readFileSync(join(dir, "granted.tsr")));
const GEN = new Date(vectors["gen_time"] ?? "");
const bytes = (hex: string | undefined) => Uint8Array.from(Buffer.from(hex ?? "", "hex"));
const GOOD: AnswerExpectation = {
  root: bytes(vectors["root_hex"]),
  nonce: bytes(vectors["nonce_hex"]),
  policyOid: vectors["policy_oid"] ?? "",
  builtAt: new Date(GEN.getTime() - 300_000),
  now: GEN,
};
/** token, [0], SignedData, encapContentInfo, [0], OCTET STRING */
const E_CONTENT = [1, 1, 0, 2, 1, 0];

const node = (from: asn1js.BaseBlock, path: number[]): asn1js.BaseBlock =>
  path.reduce<asn1js.BaseBlock>((b, i) => {
    const next = b instanceof asn1js.Constructed ? b.valueBlock.value[i] : undefined;
    if (next === undefined) throw new Error(`no member ${String(i)}`);
    return next;
  }, from);

function as<T extends asn1js.BaseBlock>(
  b: asn1js.BaseBlock,
  kind: abstract new (...a: never[]) => T,
): T {
  if (!(b instanceof kind)) throw new Error("unexpected block");
  return b;
}

/** The granted answer with its TSTInfo's genTime written as `text` (checks 1–6 only). */
function withGenTime(text: string): Uint8Array {
  const outer = asn1js.fromDER(GRANTED.slice().buffer).result;
  const octets = as(node(outer, E_CONTENT), asn1js.OctetString);
  const tst = as(asn1js.fromDER(octets.valueBlock.valueHexView.slice().buffer).result, asn1js.Sequence); // prettier-ignore
  const crafted = Uint8Array.from([0x18, text.length, ...Buffer.from(text, "latin1")]);
  tst.valueBlock.value[4] = asn1js.fromDER(crafted.buffer).result;
  const parent = as(node(outer, E_CONTENT.slice(0, -1)), asn1js.Constructed);
  parent.valueBlock.value[0] = new asn1js.OctetString({ valueHex: tst.toBER(false) });
  return new Uint8Array(outer.toBER(false));
}

describe("genTimeText (ADR-035 §3.4)", () => {
  it("a whole answer that passes hands over genTime's own text, the same instant as genTime", async () => {
    const result = await checkTimestampResponse(GRANTED, {
      ...GOOD,
      trustAnchorsPem: readFileSync(join(dir, "ca.crt"), "utf8"),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.genTimeText).toMatch(/^[0-9]{14}(\.[0-9]+)?Z$/);
    const t = result.genTimeText;
    const iso = `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(8, 10)}:${t.slice(10, 12)}:${t.slice(12)}`; // prettier-ignore
    expect(new Date(iso).getTime()).toBe(result.genTime.getTime());
  });

  it("keeps every fraction digit that genTime, a Date, cuts", () => {
    const base = GEN.toISOString().replace(/[-:T]|\.000Z/g, "");
    const result = checkAnswerStructure(withGenTime(`${base}.000123Z`), GOOD);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.answer.genTimeText).toBe(`${base}.000123Z`);
    expect(result.answer.genTime.getTime()).toBe(GEN.getTime());
  });
});
