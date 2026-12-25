// The proofs inside an evidence pack (ADR-034 §4.2, §4.4), where the shared vectors do not reach:
// the bounds that need a large input, and what is named as not checked.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifyEvidencePackProofs } from "../src/index.js";
import { MAX_PACK_BYTES, openPack } from "../src/pack/zip.js";
import { packOf, RID, text } from "./pack-helpers.js";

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

describe("the bounds of the proofs in a pack", () => {
  const proofs = (files: [string, Uint8Array][]) =>
    verifyEvidencePackProofs(packOf(files), jwks, options);
  const day = (i: number): string => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);

  it("gives at most 4096 anchor rows, and one more for each file past them", async () => {
    const list = text(JSON.stringify(Array.from({ length: 1000 }, () => 0)));
    const files = Array.from({ length: 6 }, (_, i): [string, Uint8Array] => [
      `anchors/${day(i)}.json`,
      i === 5 ? text(JSON.stringify(Array.from({ length: 95 }, () => 0))) : list,
    ]);
    const { anchors } = await proofs(files);
    expect(anchors).toHaveLength(4096);
    expect(anchors?.filter((a) => a.result === "too_many").map((a) => a.period)).toEqual([day(4)]);
    const more = await proofs([...files, [`anchors/${day(6)}.json`, text("not JSON")]]);
    expect(more.anchors?.at(-1)).toMatchObject({ period: day(6), result: "too_many" });
  });

  it("gives at most 4096 confirmation lines, and one more for each file past them", async () => {
    const cid = (i: number): string =>
      `confirmations/0c3f0a1e-6a0e-4c3e-9a51-${String(i).padStart(12, "0")}.jws`;
    const files = Array.from({ length: 66 }, (_, i): [string, Uint8Array] => [
      cid(i),
      text("\n".repeat(64)),
    ]);
    const { confirmations } = await proofs(files);
    expect(confirmations).toHaveLength(4096 + 2);
    expect(confirmations?.every((c) => c.verdict.result === "malformed")).toBe(true);
  });

  it("tries at most 4096 proofs", async () => {
    const pack = openPack(vector("anchor: included, up to the root file"));
    if (typeof pack === "string") throw new Error(pack);
    const bytes = (name: string) => pack.read(name, MAX_PACK_BYTES) as Uint8Array;
    const [entry] = JSON.parse(new TextDecoder().decode(bytes("anchors/2026-12-16.json"))) as [
      { path: string[] },
    ];
    const jws = new TextDecoder().decode(bytes("receipt.jws")).trim();
    // 64 lines with the entry's labels, no two the same: only the signature differs
    const lines = Array.from({ length: 64 }, (_, i) => jws.slice(0, -4) + `AA${String(i + 10)}`);
    const wrong = { ...entry, path: ["0".repeat(64), ...entry.path.slice(1)] };
    const { anchors } = await proofs([
      ["anchors/2026-12-16.json", text(JSON.stringify(Array.from({ length: 65 }, () => wrong)))],
      ["receipt.jws", text(lines.join("\n"))],
    ]);
    expect(anchors?.slice(0, 64).every((a) => a.result === "not_included")).toBe(true);
    expect(anchors?.[64]?.result).toBe("too_many");
  });

  it("does not build what a small pack inflates to", async () => {
    const files = ["{},", "[],", "["].flatMap((x, i): [string, Uint8Array][] => [
      [`anchors/${day(i)}.json`, text(x.repeat(8_000_000 / x.length))],
    ]);
    files.push(["receipt.jws", new Uint8Array(MAX_PACK_BYTES).fill(10)]);
    const started = performance.now();
    const v = await proofs(files);
    expect(performance.now() - started).toBeLessThan(5000);
    expect(v.anchors?.map((a) => a.result)).toEqual(["too_many", "too_many", "too_many"]);
    expect(v.signatures).toHaveLength(1);
    expect(v.not_checked).toEqual(files.slice(0, 3).map(([name]) => name));
  });

  it("calls a root file checked only when an entry reached it", async () => {
    const root: [string, Uint8Array] = ["anchors/2026-12-16.root", new Uint8Array(32)];
    for (const x of ["[]", "no", "[{}]"]) {
      const v = await proofs([["anchors/2026-12-16.json", text(x)], root]);
      expect(v.not_checked).toEqual(["anchors/2026-12-16.root"]);
    }
    const differs = vector("anchor: a consistent tree whose root is not the root file's");
    const v = await verifyEvidencePackProofs(differs, jwks, options);
    expect(v.not_checked).toEqual(["README.txt", "receipt.json"]);
  });

  it("names the files whose content it did not check", async () => {
    const v = await verifyEvidencePackProofs(
      vector("anchor: included, up to the root file"),
      jwks,
      options,
    );
    expect(v.pack.files).toHaveLength(5);
    expect(v.not_checked).toEqual(["README.txt", "receipt.json"]);
  });

  it("throws a TypeError only for the caller's own options", async () => {
    const pack = vector("valid: a private pack");
    for (const o of [null, {}, { ...options, expectedKind: "recheck" }, { expectedKind: "action" }])
      await expect(
        verifyEvidencePackProofs(pack, jwks, o as unknown as typeof options),
      ).rejects.toThrow(TypeError);
  });
});
