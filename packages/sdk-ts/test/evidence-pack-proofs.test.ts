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

  const cid = (i: number): string =>
    `confirmations/0c3f0a1e-6a0e-4c3e-9a51-${String(i).padStart(12, "0")}.jws`;

  /** The JWS, its entry and the root file of the vector whose anchor holds. */
  const included = () => {
    const pack = openPack(vector("anchor: included, up to the root file"));
    if (typeof pack === "string") throw new Error(pack);
    const bytes = (name: string) => pack.read(name, MAX_PACK_BYTES) as Uint8Array;
    const read = (name: string) => new TextDecoder().decode(bytes(name));
    const [entry] = JSON.parse(read("anchors/2026-12-16.json")) as [{ path: string[] }];
    return { entry, jws: read("receipt.jws").trim(), root: bytes("anchors/2026-12-16.root") };
  };

  it("reads 2000 anchor entries over a pack, and gives one result for a file past them", async () => {
    const list = (n: number) => text(JSON.stringify(Array.from({ length: n }, () => 0)));
    const { anchors, not_checked } = await proofs([
      [`anchors/${day(0)}.json`, list(1000)],
      [`anchors/${day(1)}.json`, list(999)],
      [`anchors/${day(2)}.json`, list(2)],
      [`anchors/${day(3)}.json`, list(1)],
      [`anchors/${day(4)}.json`, list(1)],
    ]);
    expect(anchors).toHaveLength(2002);
    const past = anchors?.filter((a) => a.result === "too_many").map((a) => a.period);
    expect(past).toEqual([day(2), day(4)]);
    expect(not_checked).toEqual([`anchors/${day(2)}.json`, `anchors/${day(4)}.json`]);
  });

  it("reads 2000 lines over a pack's JWS files, receipt.jws first", async () => {
    const blank = (n: number) => text("\n".repeat(n));
    const { signatures, confirmations, not_checked } = await proofs([
      [cid(0), blank(1000)],
      [cid(1), blank(501)],
      [cid(2), text(`${"\n".repeat(499)}x`)],
      [cid(3), blank(1)],
      ["receipt.jws", blank(500)],
    ]);
    expect(signatures).toHaveLength(500);
    expect(confirmations).toHaveLength(1502);
    expect(confirmations?.every((c) => c.verdict.result === "malformed")).toBe(true);
    expect(not_checked).toEqual([cid(1), cid(3)]);
  });

  it("counts the bytes of a file that it then refuses for its lines", async () => {
    const MIB = 1024 * 1024;
    const { not_checked } = await proofs([
      [cid(0), new Uint8Array(3 * MIB).fill(10)],
      [cid(1), new Uint8Array(MIB + 1).fill(0x41)],
      [cid(2), new Uint8Array(MIB).fill(0x41)],
      ["receipt.jws", new Uint8Array()],
    ]);
    expect(not_checked).toEqual([cid(0), cid(1)]);
  });

  it("counts the bytes of an anchor file that it then refuses for its entries, or cannot read", async () => {
    const MIB = 1024 * 1024;
    const first = [JSON.stringify(Array.from({ length: 1001 }, () => 0)), "[0"];
    for (const [i, result] of (["too_many", "malformed"] as const).entries()) {
      const { anchors, not_checked } = await proofs([
        [`anchors/${day(0)}.json`, text((first[i] ?? "").padEnd(3 * MIB, " "))],
        [`anchors/${day(1)}.json`, text("[]".padEnd(MIB + 1, " "))],
        [`anchors/${day(2)}.json`, text("[]".padEnd(MIB, " "))],
      ]);
      expect(anchors?.map((x) => [x.period, x.result])).toEqual([
        [day(0), result],
        [day(1), "too_many"],
      ]);
      expect(not_checked).toContain(`anchors/${day(1)}.json`);
      expect(not_checked).not.toContain(`anchors/${day(2)}.json`);
    }
  });

  it("reads 4 MiB over a pack's JWS files, and as much over its anchor files", async () => {
    const MIB = 1024 * 1024;
    const long = (n: number) => new Uint8Array(n).fill(0x41);
    const json = (n: number) => text("[]".padEnd(n, " "));
    const { anchors, not_checked } = await proofs([
      [`anchors/${day(0)}.json`, json(3 * MIB)],
      [`anchors/${day(1)}.json`, json(MIB + 1)],
      [`anchors/${day(2)}.json`, json(MIB)],
      [`anchors/${day(3)}.json`, json(2)],
      [cid(0), long(3 * MIB)],
      [cid(1), long(MIB + 1)],
      [cid(2), long(MIB)],
      ["receipt.jws", new Uint8Array()],
    ]);
    expect(anchors?.map((a) => a.period)).toEqual([day(1), day(3)]);
    expect(not_checked).toEqual([`anchors/${day(1)}.json`, `anchors/${day(3)}.json`, cid(1)]);
  });

  it("tries at most 2000 proofs", async () => {
    const pack = openPack(vector("anchor: included, up to the root file"));
    if (typeof pack === "string") throw new Error(pack);
    const bytes = (name: string) => pack.read(name, MAX_PACK_BYTES) as Uint8Array;
    const [entry] = JSON.parse(new TextDecoder().decode(bytes("anchors/2026-12-16.json"))) as [
      { path: string[] },
    ];
    const jws = new TextDecoder().decode(bytes("receipt.jws")).trim();
    // 60 lines with the entry's labels, no two the same (only the signature differs), and one of another key
    const lines = Array.from({ length: 60 }, (_, i) => jws.slice(0, -4) + `AA${String(i + 10)}`);
    const [header = "", ...rest] = jws.split(".");
    const kid = "lr-202612-00000000";
    const parsed = JSON.parse(Buffer.from(header, "base64url").toString()) as object;
    lines.push(
      [Buffer.from(JSON.stringify({ ...parsed, kid })).toString("base64url"), ...rest].join("."),
    );
    const wrong = { ...entry, path: ["0".repeat(64), ...entry.path.slice(1)] };
    // 33 × 60 tries leave 20: too few for one more entry of that kind, enough for the other key's
    const list = [...Array.from({ length: 34 }, () => wrong), { ...wrong, kid }];
    const { anchors, not_checked } = await proofs([
      ["anchors/2026-12-16.json", text(JSON.stringify(list))],
      ["receipt.jws", text(lines.join("\n"))],
    ]);
    expect(anchors?.slice(0, 33).every((a) => a.result === "not_included")).toBe(true);
    expect(anchors?.slice(33).map((a) => a.result)).toEqual(["too_many", "not_included"]);
    expect(not_checked).toEqual(["anchors/2026-12-16.json"]);
  });

  it("tries the last of the 2000 proofs", async () => {
    const pack = openPack(vector("anchor: included, up to the root file"));
    if (typeof pack === "string") throw new Error(pack);
    const bytes = (name: string) => pack.read(name, MAX_PACK_BYTES) as Uint8Array;
    const [entry] = JSON.parse(new TextDecoder().decode(bytes("anchors/2026-12-16.json"))) as [
      { path: string[] },
    ];
    const jws = new TextDecoder().decode(bytes("receipt.jws")).trim();
    const lines = Array.from({ length: 50 }, (_, i) => jws.slice(0, -4) + `AA${String(i + 10)}`);
    const wrong = { ...entry, path: ["0".repeat(64), ...entry.path.slice(1)] };
    const { anchors } = await proofs([
      ["anchors/2026-12-16.json", text(JSON.stringify(Array.from({ length: 41 }, () => wrong)))],
      ["receipt.jws", text(lines.join("\n"))],
    ]);
    // 40 × 50 tries are all 2000
    expect(anchors?.slice(39).map((x) => x.result)).toEqual(["not_included", "too_many"]);
  });

  it("tries no proof against a line that is not a compact JWS, whatever labels it holds", async () => {
    const pack = openPack(vector("anchor: included, up to the root file"));
    if (typeof pack === "string") throw new Error(pack);
    const bytes = (name: string) => pack.read(name, MAX_PACK_BYTES) as Uint8Array;
    const [entry] = JSON.parse(new TextDecoder().decode(bytes("anchors/2026-12-16.json"))) as [
      object,
    ];
    const jws = new TextDecoder().decode(bytes("receipt.jws")).trim();
    const [header = "", payload = "", signature = ""] = jws.split(".");
    // four parts, two parts, and a character that base64url does not have
    const lines = Array.from(
      { length: 1500 },
      (_, i) =>
        [
          `${jws}.${String(i)}`,
          `${header}.${payload}${" ".repeat(i)}`,
          `${header}.${payload}.${signature}~${String(i)}`,
        ][i % 3],
    );
    const { anchors } = await proofs([
      ["anchors/2026-12-16.json", text(JSON.stringify(Array.from({ length: 5 }, () => entry)))],
      ["anchors/2026-12-16.root", bytes("anchors/2026-12-16.root")],
      ["receipt.jws", text([jws, ...lines].join("\n"))],
    ]);
    expect(anchors?.map((a) => [a.result, a.signature_index])).toEqual(
      Array.from({ length: 5 }, () => ["included", 0]),
    );
  });

  it("tries no proof against a line longer than a receipt's JWS can be", async () => {
    const { entry, jws, root } = included();
    const long = Array.from({ length: 150 }, (_, i) => `${jws}${"A".repeat(24_000)}${String(i)}`);
    const lines = [jws, ...long];
    const { anchors } = await proofs([
      ["anchors/2026-12-16.json", text(JSON.stringify(Array.from({ length: 20 }, () => entry)))],
      ["anchors/2026-12-16.root", root],
      ["receipt.jws", text(lines.join("\n"))],
    ]);
    expect(anchors?.map((a) => a.result)).toEqual(Array.from({ length: 20 }, () => "included"));
  });

  it("does not check an entry of a JWS file that is not ASCII, and says so", async () => {
    const { entry, jws, root } = included();
    const v = await proofs([
      ["anchors/2026-12-16.json", text(JSON.stringify([entry]))],
      ["anchors/2026-12-16.root", root],
      [cid(0), text("é")],
      ["receipt.jws", text(`${jws}\né`)],
    ]);
    expect(v.signatures?.map((x) => x.result)).toEqual(["malformed"]);
    expect(v.confirmations?.map((x) => x.verdict.result)).toEqual(["malformed"]);
    expect(v.anchors?.map((x) => x.result)).toEqual(["not_checked"]);
    expect(v.not_checked).toEqual(expect.arrayContaining(["receipt.jws", cid(0)]));
  });

  it("does not build what a small pack inflates to", async () => {
    const files = ["{},", "[],", "["].map((x, i): [string, Uint8Array] => [
      `anchors/${day(i)}.json`,
      text(x.repeat(3_900_000 / x.length)),
    ]);
    files.push(["receipt.jws", new Uint8Array(MAX_PACK_BYTES).fill(10)]);
    const v = await proofs(files);
    expect(v.anchors?.map((a) => a.result)).toEqual(["too_many", "too_many", "too_many"]);
    expect(v.signatures).toHaveLength(1);
    expect(v.not_checked).toEqual(files.map(([name]) => name));
  });

  it("calls an anchor file and a root file checked only when an entry says so", async () => {
    const names = async (name: string) =>
      (await verifyEvidencePackProofs(vector(name), jwks, options)).not_checked;
    const fixed = ["README.txt", "receipt.json"];
    expect(await names("anchor: a leaf whose signature fails never counts as included")).toEqual(
      fixed,
    );
    expect(await names("anchor: a proof does not hold")).toEqual([
      "README.txt",
      "anchors/2026-12-16.root",
      "receipt.json",
    ]);
    expect(await names("anchor: a receipt.jws over a bound: its entry is not checked")).toEqual([
      "README.txt",
      "anchors/2026-12-16.json",
      "anchors/2026-12-16.root",
      "receipt.json",
      "receipt.jws",
    ]);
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
