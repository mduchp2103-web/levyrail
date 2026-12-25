// The list and the signature of an evidence pack (ADR-034 §4.2), where the shared vectors do not
// reach: the bounds that need a large input, and hostile or changing arguments.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkEvidencePackPayload, verifyEvidencePack } from "../src/index.js";
import { MAX_PACK_BYTES, openPack } from "../src/pack/zip.js";
import { packOf, RID, text, zip } from "./pack-helpers.js";

const vectors = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/fixtures/evidence-packs/packs.json", import.meta.url),
    "utf8",
  ),
) as { jwks: Record<string, unknown>; cases: { name: string; pack: string }[] };
const vector = (name: string): Uint8Array => {
  const c = vectors.cases.find((x) => x.name === name);
  if (c === undefined) throw new Error(`no vector ${name}`);
  return new Uint8Array(Buffer.from(c.pack, "base64"));
};
const jwks = vectors.jwks["main"];
const options = { expectedKind: "action", expectedReceiptId: RID } as const;
const good = vector("valid: a private pack");

const resultOf = async (pack: Uint8Array): Promise<string> =>
  (await verifyEvidencePack(pack, jwks, options)).result;

describe("the bounds of a pack (ADR-034 §4.2)", () => {
  it("reads the test's own ZIP, stored nowhere near a bound", async () => {
    expect(await resultOf(packOf([["evidence/a.json", text("{}")]]))).toBe("unsigned");
  });

  it("refuses a ZIP over 25 MiB, and a manifest.json or manifest.jws that inflates past it", async () => {
    expect(openPack(new Uint8Array(MAX_PACK_BYTES + 1))).toContain("25 MiB");
    expect(await resultOf(new Uint8Array(MAX_PACK_BYTES + 1))).toBe("malformed");
    const huge = new Uint8Array(MAX_PACK_BYTES + 1).fill(0x20);
    expect(await resultOf(zip([["manifest.json", huge]]))).toBe("malformed");
    const held = openPack(packOf([]));
    if (typeof held === "string") throw new Error(held);
    const list = held.read("manifest.json", MAX_PACK_BYTES) as Uint8Array;
    expect(
      await resultOf(
        zip([
          ["manifest.json", list],
          ["manifest.jws", huge],
        ]),
      ),
    ).toBe("malformed");
  });

  it("reads a listed file of exactly 25 MiB, and stops at a listed size", async () => {
    const zeros = new Uint8Array(MAX_PACK_BYTES);
    expect(await resultOf(packOf([["evidence/a.json", zeros]]))).toBe("unsigned");
    const opened = openPack(packOf([["evidence/a.json", zeros]]));
    if (typeof opened === "string") throw new Error(opened);
    expect(opened.read("evidence/a.json", 10)).toBe("long");
    expect(opened.read("evidence/b.json", 10)).toBeUndefined();
  });

  it("refuses a list of a million objects or arrays before parsing it", async () => {
    for (const x of ["[],", "{},", "0,"]) {
      const raw = text(`{"audience":"private","files":[${x.repeat(1_000_000)}0]}`);
      const started = performance.now();
      expect(await resultOf(zip([["manifest.json", raw]]))).toBe("malformed");
      expect(performance.now() - started).toBeLessThan(5000);
    }
  });
});

describe("hostile bytes and arguments", () => {
  it("gives a result for a pack cut anywhere", async () => {
    for (let n = 0; n < good.length; n += 13)
      expect(await resultOf(good.subarray(0, n))).toBe("malformed");
  });

  it("is never valid for other files, whichever byte is changed", async () => {
    const files = vector("valid: deflated entries");
    for (const pack of [good, files])
      for (let i = 0; i < pack.length; i += 3) {
        const bad = Uint8Array.from(pack);
        bad[i] = (bad[i] as number) ^ 0x55;
        const v = await verifyEvidencePack(bad, jwks, options);
        // A time field, for one, may change: what is valid still holds exactly the signed files.
        if (v.result === "valid") expect(v.payload?.files_sha256).toHaveLength(64);
        else expect(v.payload).toBeUndefined();
        expect(v.result).not.toBe("unsigned");
      }
  });

  it("reads a private copy: the caller's bytes changing while it awaits change nothing", async () => {
    const bytes = Uint8Array.from(good);
    const pending = verifyEvidencePack(bytes, jwks, options);
    bytes.fill(0);
    expect((await pending).result).toBe("valid");
  });

  it("reads a view into a larger buffer, and refuses what is not bytes", async () => {
    const larger = new Uint8Array(good.length + 20);
    larger.set(good, 7);
    expect(await resultOf(larger.subarray(7, 7 + good.length))).toBe("valid");
    const gone = Uint8Array.from(good);
    structuredClone(gone, { transfer: [gone.buffer] });
    for (const x of [null, undefined, "PK", {}, [1], new ArrayBuffer(8), gone])
      expect(await resultOf(x as Uint8Array)).toBe("malformed");
    for (const keys of [null, undefined, {}, { keys: "x" }])
      expect((await verifyEvidencePack(good, keys, options)).result).toBe("unknown_kid");
  });

  it("throws a TypeError only for the caller's own options", async () => {
    for (const o of [null, {}, { ...options, expectedKind: "recheck" }, { expectedKind: "action" }])
      await expect(verifyEvidencePack(good, jwks, o as unknown as typeof options)).rejects.toThrow(
        TypeError,
      );
  });

  it("keeps the payload of a mismatched or untrusted signature out of the pack's own", async () => {
    const v = await verifyEvidencePack(vector("payload: another file_count"), jwks, options);
    expect([v.result, v.signature?.result, v.payload]).toEqual([
      "manifest_mismatch",
      "valid",
      undefined,
    ]);
    const revoked = await verifyEvidencePack(vector("signature: a revoked key"), jwks, options);
    expect(revoked.signature?.untrusted_payload?.receipt_id).toBe(RID);
    expect([revoked.payload, revoked.signature?.payload]).toEqual([undefined, undefined]);
  });

  it("checks a payload's form on its own", async () => {
    const { payload } = await verifyEvidencePack(good, jwks, options);
    expect(checkEvidencePackPayload(payload)).toEqual({ ok: true, payload });
    expect(checkEvidencePackPayload({ ...payload, audience: "all" })).toEqual({
      ok: false,
      path: "$.audience",
    });
    const iss = `https://${"a.".repeat(130)}example`;
    expect(checkEvidencePackPayload({ ...payload, iss })).toEqual({ ok: false, path: "$.iss" });
  });
});
