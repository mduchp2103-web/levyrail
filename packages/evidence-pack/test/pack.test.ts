// The list and the ZIP of an evidence pack (ADR-034 §4.2), read back by the SDK's own verifier and by
// two other readers (unzip and Python's zipfile): what this package writes, every reader reads alike.
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalize, verifyEvidencePack } from "@levyrail/sdk";
import { describe, expect, it } from "vitest";
import {
  MAX_PACK_BYTES,
  type PackFile,
  type PackList,
  type PackOf,
  PackTooLargeError,
  packList,
  packZip,
  summaryId,
} from "../src/index.js";

const ISS = "https://api.pack.example";
const ID = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1a01";
const OF: PackOf = { kind: "action", receiptId: ID, audience: "private" };
const file = (path: string, meaning: PackFile["meaning"], text: string): PackFile => ({
  path,
  meaning,
  data: new TextEncoder().encode(text),
});
const README = file("README.txt", "readme", "How to check this pack.\n");
const RECEIPT = file("receipt.json", "receipt", `{"note":"${"a".repeat(2000)}","ż":"łódź"}`);
const SNAPSHOT = file("snapshot/title.json", "snapshot", '{"title":"Secret draft"}');
const EVIDENCE = file("evidence/title.json", "evidence", '{"title_sha256":"00"}');
const FILES = [RECEIPT, SNAPSHOT, README, EVIDENCE];

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const x = publicKey.export({ format: "jwk" }).x ?? "";
const kid = `lr-202612-${createHash("sha256").update(Buffer.from(x, "base64url")).digest("hex").slice(0, 8)}`;
const jwks = { issuer: ISS, keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", kid, x, status: "active" }] }; // prettier-ignore
const b64 = (s: string) => Buffer.from(s).toString("base64url");
const signed = (of: PackOf, l: PackList): string => {
  const payload = canonicalize({
    iss: ISS,
    schema: "levyrail.evidence_pack.v1",
    receipt_kind: of.kind,
    receipt_id: of.receiptId,
    audience: of.audience,
    files_sha256: createHash("sha256").update(canonicalize(l.listed)).digest("hex"),
    file_count: String(l.listed.length),
  });
  const input = `${b64(canonicalize({ alg: "EdDSA", kid, typ: "levyrail-pack+jws" }))}.${b64(payload)}`;
  return `${input}.${sign(null, Buffer.from(input), privateKey).toString("base64url")}`;
};
const verify = (zip: Uint8Array, of: PackOf = OF) =>
  verifyEvidencePack(zip, jwks, {
    expectedKind: of.kind,
    expectedReceiptId: of.receiptId,
    expectedIssuer: ISS,
  });

describe("the list and the ZIP", () => {
  it("a signed pack verifies as valid; without the JWS it is unsigned", async () => {
    for (const of of [OF, { ...OF, kind: "verification" as const }]) {
      const l = packList(of, FILES);
      expect(await verify(packZip(l, signed(of, l)), of)).toMatchObject({
        result: "valid",
        audience: "private",
        files: ["README.txt", "evidence/title.json", "receipt.json", "snapshot/title.json"],
      });
      expect((await verify(packZip(l, null), of)).result).toBe("unsigned");
    }
  });

  it("the same files in any order give the same bytes", () => {
    const [a, b] = [packList(OF, FILES), packList(OF, [...FILES].reverse())];
    expect(Buffer.from(b.manifest).equals(a.manifest)).toBe(true);
    expect(Buffer.from(packZip(b, null)).equals(packZip(a, null))).toBe(true);
  });

  it("a private_withheld list names a snapshot without its size or hash, and the ZIP does not hold it", async () => {
    const of: PackOf = { ...OF, audience: "private_withheld" };
    const l = packList(of, FILES);
    expect(l.listed.find((f) => f.meaning === "snapshot")).toEqual({ path: "snapshot/title.json", meaning: "snapshot", size: null, sha256: null }); // prettier-ignore
    const zip = packZip(l, signed(of, l));
    expect(await verify(zip)).toMatchObject({ result: "valid", audience: "private_withheld" });
    const all = Buffer.concat([zip, l.manifest]).toString("latin1");
    for (const s of ["Secret draft", createHash("sha256").update(SNAPSHOT.data).digest("hex")])
      expect(all).not.toContain(s);
  });

  it("a public pack refuses evidence and snapshots; a path twice is refused", () => {
    const of: PackOf = { ...OF, audience: "public" };
    expect(packList(of, [README, RECEIPT]).listed).toHaveLength(2);
    expect(() => packList(of, [README, EVIDENCE])).toThrow("holds no evidence");
    expect(() => packList(of, [README, SNAPSHOT])).toThrow("holds no snapshot");
    expect(() => packList(OF, [README, RECEIPT, README])).toThrow(
      "README.txt is in the pack twice",
    );
  });

  it("unzip and Python's zipfile read the same names, bytes and fixed times", () => {
    const l = packList(OF, FILES);
    const dir = mkdtempSync(join(tmpdir(), "pack-"));
    try {
      const at = join(dir, "p.zip");
      writeFileSync(at, packZip(l, "a.b.c"));
      expect(execFileSync("unzip", ["-tq", at]).toString()).toContain("No errors detected");
      const py = `import json,sys,zipfile
z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None
print(json.dumps([[i.filename,list(i.date_time),z.read(i).hex(),i.compress_type] for i in z.infolist()]))`;
      const read = JSON.parse(execFileSync("python3", ["-I", "-c", py, at]).toString()) as [string, number[], string, number][]; // prettier-ignore
      expect(read.map((e) => e[0])).toEqual(["manifest.json", "manifest.jws", ...l.files.map((f) => f.path)]); // prettier-ignore
      expect(read[0]?.[2]).toBe(Buffer.from(l.manifest).toString("hex"));
      l.files.forEach((f, i) => {
        expect(read[i + 2]?.[2]).toBe(Buffer.from(f.data).toString("hex"));
      });
      expect(new Set(read.map((e) => String(e[1])))).toEqual(new Set(["1980,1,1,0,0,0"]));
      // the long receipt is deflated, the short JWS is stored
      expect([read[1]?.[3], read.find((e) => e[0] === "receipt.json")?.[3]]).toEqual([0, 8]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("over 25 MiB, or too many files, is one error, and a pack just under the limit still verifies", async () => {
    const big = (n: number): PackFile => ({ path: "summary.pdf", meaning: "summary", data: randomBytes(n) }); // prettier-ignore
    expect(() => packList(OF, [big(MAX_PACK_BYTES + 1)])).toThrow(PackTooLargeError);
    expect(() => packZip(packList(OF, [big(MAX_PACK_BYTES)]), null)).toThrow(PackTooLargeError);
    const under = packZip(packList(OF, [big(MAX_PACK_BYTES - 600)]), null);
    expect(under.length).toBeLessThanOrEqual(MAX_PACK_BYTES);
    expect((await verify(under)).result).toBe("unsigned");
    const many = (n: number) => Array.from({ length: n }, (_, i) => file(`evidence/c${String(i)}.json`, "evidence", "")); // prettier-ignore
    expect(() => packList(OF, many(10_001))).toThrow(PackTooLargeError);
    // 10000 listed files and the list itself are one entry too many for the ZIP
    expect(() => packZip(packList(OF, many(10_000)), null)).toThrow(PackTooLargeError);
    const zeros = { data: new Uint8Array(MAX_PACK_BYTES), meaning: "evidence" as const };
    const eleven = Array.from({ length: 11 }, (_, i) => ({ ...zeros, path: `evidence/z${String(i)}.json` })); // prettier-ignore
    expect(() => packList(OF, eleven)).toThrow(PackTooLargeError);
  }, 60_000);

  it("the summary's id covers every file but the summary, the receipt and the audience", () => {
    const pdf = file("summary.pdf", "summary", "%PDF");
    const id = summaryId(OF, packList(OF, FILES).listed);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(summaryId(OF, packList(OF, [...FILES, pdf]).listed)).toBe(id);
    const other = [
      summaryId({ ...OF, audience: "public" }, packList(OF, FILES).listed),
      summaryId({ ...OF, kind: "verification" }, packList(OF, FILES).listed),
      summaryId(OF, packList(OF, [README]).listed),
    ];
    expect(new Set([id, ...other]).size).toBe(4);
  });
});
