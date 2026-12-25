// The packs both verifiers are tested on (tests/contract/fixtures/evidence-packs): this builder writes the
// same list, byte for byte, for the files of every signed pack whose list is a valid one.
import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { expect, it } from "vitest";
import {
  type ListedFile,
  type PackContent,
  type PackMeaning,
  type PackOf,
  packFiles,
  packList,
} from "../src/index.js";

interface Case { name: string; pack: string; expected: { result?: string } } // prettier-ignore
const { cases } = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/fixtures/evidence-packs/packs.json", import.meta.url),
    "utf8",
  ),
) as { cases: Case[] };

/** The entries of a ZIP that a verifier already calls well formed. */
const entries = (zip: Buffer): Map<string, Buffer> => {
  const out = new Map<string, Buffer>();
  let at = zip.readUInt32LE(zip.length - 6);
  while (zip.readUInt32LE(at) === 0x02014b50) {
    const [method, size, name, extra, note, local] = [zip.readUInt16LE(at + 10), zip.readUInt32LE(at + 20), zip.readUInt16LE(at + 28), zip.readUInt16LE(at + 30), zip.readUInt16LE(at + 32), zip.readUInt32LE(at + 42)]; // prettier-ignore
    const from = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(from, from + size);
    out.set(
      zip.toString("utf8", at + 46, at + 46 + name),
      method === 0 ? raw : inflateRawSync(raw),
    );
    at += 46 + name + extra + note;
  }
  return out;
};

const listOf = (c: Case) => {
  const files = entries(Buffer.from(c.pack, "base64"));
  const manifest = String(files.get("manifest.json"));
  const list = JSON.parse(manifest) as { receipt_kind: PackOf["kind"]; receipt_id: string; audience: PackOf["audience"]; files: (Omit<ListedFile, "meaning"> & { meaning: string })[] }; // prettier-ignore
  return { files, manifest, list };
};
const valid = cases.filter((c) => c.expected.result === "valid");
// A re-check's receipt is a code this builder does not write yet (after the debut).
const rechecked = (c: Case) => listOf(c).list.files.some((f) => f.meaning === "recheck_receipt");
const own = valid.filter((c) => !rechecked(c));

it("covers every audience, and leaves out only the packs with a re-check", () => {
  expect(new Set(own.map((c) => listOf(c).list.audience))).toEqual(new Set(["private", "private_withheld", "public"])); // prettier-ignore
  expect(own.length).toBeGreaterThanOrEqual(78);
});

it.each(own)("$name", (c) => {
  const { files, manifest, list } = listOf(c);
  const of = { kind: list.receipt_kind, receiptId: list.receipt_id, audience: list.audience };
  const given = [...list.files].reverse().map((f) => ({ path: f.path, meaning: f.meaning as PackMeaning, data: files.get(f.path) ?? Buffer.alloc(0) })); // prettier-ignore
  expect(Buffer.from(packList(of, given).manifest).toString()).toBe(manifest);
});

/** What a private receipt always says of itself; the shared packs' receipts are shorter. */
const SAID = { sandbox: false, execution: { status: "SUCCEEDED" }, state: "done" };
const full = (receipt: unknown) => ({ ...SAID, ...(receipt as object) });
/** The content that a pack's own files say it was made of; a withheld file has only its name. */
const contentOf = (
  files: Map<string, Buffer>,
  listed: readonly { path: string }[],
): PackContent => {
  const json = (path: string): unknown => JSON.parse(String(files.get(path) ?? "null"));
  const jws = (path: string) => String(files.get(path) ?? "").split("\n").slice(0, -1); // prettier-ignore
  const named = (re: RegExp) => listed.flatMap(({ path }) => re.exec(path)?.[1] ?? []);
  return {
    issuer: "https://api.levyrail.com",
    receipt: full(json("receipt.json")),
    signatures: jws("receipt.jws"),
    keys: json("jwks.json"),
    anchors: named(/^anchors\/(.+)\.json$/).map((period) => ({
      period,
      entries: json(`anchors/${period}.json`) as unknown[],
      root: files.get(`anchors/${period}.root`) ?? Buffer.alloc(0),
      token: files.get(`anchors/${period}.tst`) ?? null,
    })),
    evidence: named(/^evidence\/(.+)\.json$/).map((check) => ({ check, value: json(`evidence/${check}.json`) })), // prettier-ignore
    snapshots: named(/^snapshot\/(.+)\.json$/).map((check) => ({ check, value: json(`snapshot/${check}.json`) })), // prettier-ignore
    confirmations: named(/^confirmations\/(.+)\.jws$/).map((id) => ({ id, signatures: jws(`confirmations/${id}.jws`) })), // prettier-ignore
    signaturesWithheld: false,
    orgErased: false,
    stateAsOf: "2026-12-24T10:00:00.000Z",
  };
};

/** The packs that a builder could have written: the others are bent on purpose, for the verifiers. */
const built = own.filter(
  ({ name }) =>
  /^valid: (?!a list of no files)|^anchor: (included, up|two periods|two signatures|a timestamp token|a confirmation's entry$|a receipt's and a confirmation|a verification's entry, in its)/.test(name), // prettier-ignore
);

it("rebuilds packs with every kind of file it writes", () => {
  const meanings = new Set(built.flatMap((c) => listOf(c).list.files.map((f) => f.meaning)));
  expect([...meanings].sort()).toEqual(["confirmation", "evidence", "merkle_inclusion", "merkle_root", "public_keys", "readme", "receipt", "receipt_signature", "snapshot", "summary", "timestamp_token"]); // prettier-ignore
});

it.each(built)("the files of $name", (c) => {
  const { files, list } = listOf(c);
  const of = { kind: list.receipt_kind, receiptId: list.receipt_id, audience: list.audience };
  // The README and the summary are this builder's own text.
  const theirs = (f: { path: string }) => !["README.txt", "summary.pdf"].includes(f.path);
  const made = packFiles(of, contentOf(files, list.files), false).filter(theirs);
  const names = (all: readonly { path: string; meaning: string }[]) => all.map((f) => `${f.path} ${f.meaning}`).sort(); // prettier-ignore
  expect(names(made)).toEqual(names(list.files.filter(theirs)));
  // JSON is compared by value: the fixtures' own is not in the RFC 8785 form.
  const read = (path: string, data: Uint8Array): unknown =>
    path.endsWith(".json") ? JSON.parse(Buffer.from(data).toString()) : Buffer.from(data).toString("latin1"); // prettier-ignore
  for (const f of made) {
    const given = files.get(f.path); // a withheld file is not in the ZIP
    if (given === undefined) continue;
    const theirsRead = read(f.path, given);
    expect(read(f.path, f.data), f.path).toEqual(
      f.path === "receipt.json" ? full(theirsRead) : theirsRead,
    );
  }
});
