// The list and the signature of an evidence pack (ADR-034 §4.2), where the shared vectors do not
// reach: the bounds that need a large input, and hostile or changing arguments.
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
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

  it("names the audience and unpacks nothing for a manifest.jws over its cap", async () => {
    const held = openPack(packOf([]));
    if (typeof held === "string") throw new Error(held);
    const list = held.read("manifest.json", MAX_PACK_BYTES) as Uint8Array;
    // The data is not deflate at all: a verifier that unpacked it would call the ZIP itself bad.
    const jws = new Uint8Array(22026).fill(0x41);
    const pack = zip(
      [
        ["manifest.json", list],
        ["manifest.jws", jws],
      ],
      { "manifest.jws": new Uint8Array(40).fill(0xff) },
    );
    const v = await verifyEvidencePack(pack, jwks, options);
    expect([v.result, v.audience, v.signature?.result]).toEqual([
      "malformed",
      "private",
      "malformed",
    ]);
  });

  it("reads a listed file of exactly 25 MiB, and stops at a listed size", async () => {
    const zeros = new Uint8Array(MAX_PACK_BYTES);
    expect(await resultOf(packOf([["evidence/a.json", zeros]]))).toBe("unsigned");
    const opened = openPack(packOf([["evidence/a.json", zeros]]));
    if (typeof opened === "string") throw new Error(opened);
    expect(opened.read("evidence/a.json", 10)).toBe("long");
    expect(opened.read("evidence/b.json", 10)).toBeUndefined();
  });

  it("refuses a list with too many arrays, objects or members before parsing it", async () => {
    // Each breaks one bound alone. None is a list, so a parse would name another problem.
    const objects = 10_002;
    for (const raw of [
      `{"files":[[]]}`,
      `{"files":[${'{"a":'.repeat(objects - 1)}0${"}".repeat(objects - 1)}]}`,
      `{"files":[${"0,".repeat(40_005)}0]}`,
    ]) {
      const v = await verifyEvidencePack(zip([["manifest.json", text(raw)]]), jwks, options);
      expect([v.result, v.problem]).toEqual(["malformed", "manifest.json: not a list of files"]);
    }
  });
});

describe("the forms no shared vector pins", () => {
  const withPath = (path: string) => resultOf(packOf([[path, text("{}")]]));
  const label = "a".repeat(64);

  it("takes a check label of 64 characters and no more, and only a re-check's own two files", async () => {
    expect(await withPath(`evidence/${label}.json`)).toBe("unsigned");
    expect(await withPath(`evidence/${label}a.json`)).toBe("malformed");
    expect(await withPath(`rechecks/${RID}/receipt.json`)).toBe("unsigned");
    expect(await withPath(`rechecks/${RID}/other.json`)).toBe("malformed");
  });

  it("leaves a withheld snapshot out of the files it names", async () => {
    const pack = vector("valid: the snapshot withheld, null size and hash, not in the ZIP");
    const v = await verifyEvidencePack(pack, jwks, options);
    expect([v.result, v.audience]).toEqual(["valid", "private_withheld"]);
    expect(v.files?.length).toBeGreaterThan(0);
    expect(v.files?.filter((p) => p.startsWith("snapshot/"))).toEqual([]);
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

  it("reads the options once: a change while it awaits changes nothing", async () => {
    const given = { ...options, expectedIssuer: "https://api.levyrail.com" };
    const pending = verifyEvidencePack(good, jwks, given);
    given.expectedIssuer = "https://other.example";
    expect((await pending).result).toBe("valid");
  });

  it("never passes a key whose revocation time is unreadable, whatever its label says", async () => {
    const pack = vector("signature: a revoked key");
    for (const revoked_at of [NaN, Infinity, new Date(NaN), () => "never"]) {
      const set = jwks as { keys: { status: string }[] };
      const keys = set.keys.map((k) =>
        k.status === "revoked" ? { ...k, status: "active", revoked_at } : k,
      );
      const v = await verifyEvidencePack(pack, { ...set, keys }, options);
      expect(v.result).toBe("key_revoked");
    }
  });

  it("reads bytes made in another realm, and never throws for a pack it cannot copy", async () => {
    const foreign = runInNewContext(`new Uint8Array(${String(good.length)})`) as Uint8Array;
    foreign.set(good);
    expect(foreign instanceof Uint8Array).toBe(false);
    expect(await resultOf(foreign)).toBe("valid");
    expect(await resultOf(Buffer.from(good))).toBe("valid");
    const keys: unknown = runInNewContext(`JSON.parse(${JSON.stringify(JSON.stringify(jwks))})`);
    expect((await verifyEvidencePack(foreign, keys, options)).result).toBe("valid");
    const held = Object.assign(new URLSearchParams(), jwks); // an instance of a class
    expect((await verifyEvidencePack(good, held, options)).result).toBe("valid");
    const clamped = new Uint8ClampedArray(good) as unknown as Uint8Array;
    expect((await verifyEvidencePack(clamped, jwks, options)).problem).toBe(
      "the pack is not bytes",
    );
    class Throwing extends Uint8Array {
      override get byteLength(): number {
        throw new Error("no length");
      }
    }
    for (const x of [
      new Proxy(good, {}),
      new Throwing(8),
      new Uint16Array(8),
      new DataView(good.buffer),
    ])
      expect(await resultOf(x as Uint8Array)).toBe("malformed");
  });

  it("reads a view into a larger buffer, and refuses what is not bytes", async () => {
    const larger = new Uint8Array(good.length + 20);
    larger.set(good, 7);
    expect(await resultOf(larger.subarray(7, 7 + good.length))).toBe("valid");
    const gone = Uint8Array.from(good);
    structuredClone(gone, { transfer: [gone.buffer] });
    for (const x of [null, undefined, "PK", {}, [1], new ArrayBuffer(8), gone])
      expect(await resultOf(x as Uint8Array)).toBe("malformed");
    for (const keys of [null, undefined, {}, { keys: "x" }, "{}", 1n])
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
