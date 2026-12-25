// The list and the ZIP of an evidence pack (ADR-034 §4.2), read back by the SDK's own verifier and by
// two other readers (unzip and Python's zipfile): what this package writes, every reader reads alike.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_PACK_BYTES,
  type PackFile,
  type PackOf,
  PackTooLargeError,
  packList,
  packZip,
  summaryId,
} from "../src/index.js";
import { ID, OF, file, signed, verify } from "./support.js";

const README = file("README.txt", "readme", "How to check this pack.\n");
const RECEIPT = file("receipt.json", "receipt", `{"note":"${"a".repeat(2000)}","ż":"łódź"}`);
const SNAPSHOT = file("snapshot/title.json", "snapshot", '{"title":"Secret draft"}');
const EVIDENCE = file("evidence/title.json", "evidence", '{"title_sha256":"00"}');
const FILES = [RECEIPT, SNAPSHOT, README, EVIDENCE];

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

  it("a path its code may not name is refused, and the error does not repeat it", () => {
    for (const [path, meaning] of [
      ["evidence/../../etc/passwd.json", "evidence"],
      ["evidence/Title.json", "evidence"],
      ["evidence/title.json\n", "evidence"],
      ["evidence/title.json", "snapshot"],
      ["snapshot/a/b.json", "snapshot"],
      ["confirmations/x.jws", "confirmation"],
      ["anchors/2026-1-1.json", "merkle_inclusion"],
      ["anchors/2026-01-01.json", "merkle_root"],
      ["anchors/2026-13-45.json", "merkle_inclusion"],
      ["anchors/2026-02-30.root", "merkle_root"],
      ["readme.txt", "readme"],
    ] as const)
      expect(() => packList(OF, [file(path, meaning, "")])).toThrow(
        new Error(`not a path of ${meaning}`),
      );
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

  const big = (n: number): PackFile => ({ path: "summary.pdf", meaning: "summary", data: randomBytes(n) }); // prettier-ignore
  const many = (n: number) => Array.from({ length: n }, (_, i) => file(`evidence/c${String(i)}.json`, "evidence", "")); // prettier-ignore

  it("the largest list, of one file or of the most files, still fits the ZIP with its signature", async () => {
    for (const rest of [[], many(9_997)]) {
      // the most data the last file may have, found by the function itself
      const fits = (n: number) => {
        try {
          packList(OF, [...rest, { ...big(0), data: new Uint8Array(n) }]);
          return true;
        } catch (e) {
          expect(e).toBeInstanceOf(PackTooLargeError);
          return false;
        }
      };
      let [lo, hi] = [0, MAX_PACK_BYTES];
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (fits(mid)) lo = mid;
        else hi = mid;
      }
      const l = packList(OF, [...rest, big(lo)]);
      expect((await verify(packZip(l, signed(OF, l)))).result).toBe("valid");
      // with the list and the longest JWS a verifier takes stored as they are, there is still room, and not
      // much more
      const entry = (path: string, size: number) => 30 + 46 + 2 * path.length + size;
      const worst =
        [...rest, { path: "summary.pdf", data: new Uint8Array(lo) }].reduce((n, f) => n + entry(f.path, f.data.length), 22) + // prettier-ignore
        entry("manifest.json", l.manifest.length) + entry("manifest.jws", 22_036); // prettier-ignore
      expect(worst).toBeLessThanOrEqual(MAX_PACK_BYTES);
      expect(worst).toBeGreaterThan(MAX_PACK_BYTES - 12_000);
    }
    expect(() => packList(OF, many(9_999))).toThrow(PackTooLargeError);
  }, 60_000);

  it("the sum counts, however well the files compress, and also when they are withheld", () => {
    const zeros = { data: new Uint8Array(13 * 1024 * 1024), meaning: "evidence" as const };
    const two = Array.from({ length: 2 }, (_, i) => ({ ...zeros, path: `evidence/z${String(i)}.json` })); // prettier-ignore
    expect(() => packList(OF, two)).toThrow(PackTooLargeError);
    const kept = two.map((f, i) => ({ ...f, meaning: "snapshot" as const, path: `snapshot/z${String(i)}.json` })); // prettier-ignore
    expect(() => packList({ ...OF, audience: "private_withheld" }, kept)).toThrow(
      PackTooLargeError,
    );
  });

  it("the ZIP itself has at most 25 MiB, every header counted, and 10000 entries", () => {
    const only = (n: number, files: PackFile[] = []) => ({ manifest: randomBytes(n), listed: [], files }); // prettier-ignore
    // one stored entry, manifest.json: two headers, its name twice, the end record
    const most = MAX_PACK_BYTES - (30 + 46 + 2 * "manifest.json".length + 22);
    expect(packZip(only(most), null)).toHaveLength(MAX_PACK_BYTES);
    expect(() => packZip(only(most + 1), null)).toThrow(PackTooLargeError);
    expect(() => packZip(only(1, many(9_999)), null)).not.toThrow();
    expect(() => packZip(only(1, many(9_999)), "a.b.c")).toThrow(PackTooLargeError);
  }, 60_000);

  it("refuses a receipt id or a JWS of another form, without repeating it", () => {
    for (const receiptId of [ID.toUpperCase(), `${ID}\nTHE LIST IS SIGNED`, "", "x"])
      expect(() => packList({ ...OF, receiptId }, FILES)).toThrow(
        /^a receipt id is a lower-case UUID$/,
      );
    for (const jws of ["", "a.ł.c", "a.b.c\n"])
      expect(() => packZip(packList(OF, FILES), jws)).toThrow(/^not a compact JWS$/);
  });

  it("the summary's id covers every file but the summary, the receipt and the audience", () => {
    const pdf = file("summary.pdf", "summary", "%PDF");
    const id = summaryId(OF, packList(OF, FILES).listed);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(summaryId(OF, packList(OF, [...FILES, pdf]).listed)).toBe(id);
    const other = [
      summaryId({ ...OF, audience: "public" }, packList(OF, FILES).listed),
      summaryId({ ...OF, kind: "verification" }, packList(OF, FILES).listed),
      summaryId({ ...OF, receiptId: ID.replace("0b", "0c") }, packList(OF, FILES).listed),
      summaryId(OF, packList(OF, [README]).listed),
    ];
    expect(new Set([id, ...other]).size).toBe(5);
  });
});
