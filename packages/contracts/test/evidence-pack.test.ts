import { describe, expect, it } from "vitest";
import {
  EvidencePackFile,
  EvidencePackManifest,
  EvidencePackPayload,
  EVIDENCE_PACK_JWS_TYP,
  EVIDENCE_PACK_RESULTS,
  MAX_EVIDENCE_PACK_JWS,
} from "../src/api/evidence-pack.js";

const ID = "0a1b2c3d-0000-4000-8000-000000000001";
const H = "a".repeat(64);
const file = (path: string, meaning: string, withheld = false) => ({
  path,
  meaning,
  size: withheld ? null : "12",
  sha256: withheld ? null : H,
});
const privateFiles = [
  file("README.txt", "readme"),
  file("anchors/2026-12-16.json", "merkle_inclusion"),
  file("anchors/2026-12-16.root", "merkle_root"),
  file("anchors/2026-12-16.tst", "timestamp_token"),
  file(`confirmations/${ID}.jws`, "confirmation"),
  file("evidence/connector_read.json", "evidence"),
  file("jwks.json", "public_keys"),
  file("receipt.json", "receipt"),
  file("receipt.jws", "receipt_signature"),
  file(`rechecks/${ID}/receipt.json`, "recheck_receipt"),
  file(`rechecks/${ID}/receipt.jws`, "recheck_receipt"),
  file("snapshot/connector_read.json", "snapshot"),
  file("summary.pdf", "summary"),
];
const manifest = (over: Record<string, unknown> = {}) => ({
  schema: "levyrail.evidence_pack_manifest.v1",
  receipt_kind: "action",
  receipt_id: ID,
  audience: "private",
  files: privateFiles,
  ...over,
});
const NOT_PUBLIC = ["evidence", "snapshot", "recheck_receipt"];
const ok = (m: unknown) => EvidencePackManifest.safeParse(m).success;

describe("manifest.json (ADR-034 §4.2)", () => {
  it("accepts a private list with every code and README.txt", () => {
    expect(ok(manifest())).toBe(true);
  });

  it("accepts a private_withheld list whose snapshot has null size and hash", () => {
    const files = privateFiles.map((f) =>
      f.meaning === "snapshot" ? file(f.path, "snapshot", true) : f,
    );
    expect(ok(manifest({ audience: "private_withheld", files }))).toBe(true);
  });

  it("accepts a public list without evidence, snapshot or re-checks", () => {
    const files = privateFiles.filter((f) => !NOT_PUBLIC.includes(f.meaning));
    expect(ok(manifest({ audience: "public", files }))).toBe(true);
  });

  it("refuses a path outside the rule, or one its code does not allow", () => {
    for (const [path, meaning] of <[string, string][]>[
      ["evidence/../receipt.json", "evidence"],
      ["Receipt.json", "receipt"],
      ["/receipt.json", "receipt"],
      ["readme.txt", "readme"],
      ["receipt.json", "summary"],
      ["evidence/Connector.json", "evidence"],
      ["anchors/2026-13-01.root", "merkle_root"],
      ["anchors/2026-02-31.root", "merkle_root"],
      [`rechecks/${ID}/receipt.pdf`, "recheck_receipt"],
    ])
      expect(EvidencePackFile.safeParse(file(path, meaning)).success, path).toBe(false);
  });

  it("refuses an unknown code, a withheld non-snapshot, and half-null entries", () => {
    expect(EvidencePackFile.safeParse(file("receipt.json", "other")).success).toBe(false);
    expect(EvidencePackFile.safeParse(file("receipt.jws", "receipt_signature", true)).success).toBe(
      false,
    );
    expect(
      EvidencePackFile.safeParse({ ...file("summary.pdf", "summary"), sha256: null }).success,
    ).toBe(false);
  });

  it("refuses a size with a leading zero or over 25 MiB (ADR-034 §4.2, step 1)", () => {
    const sized = (size: string) =>
      EvidencePackFile.safeParse({ ...file("summary.pdf", "summary"), size }).success;
    expect(sized("012")).toBe(false);
    expect(sized("26214401")).toBe(false);
    expect(sized("26214400")).toBe(true);
  });

  it("refuses another key in an entry and a hash not in lower-case hex", () => {
    expect(EvidencePackFile.safeParse({ ...file("summary.pdf", "summary"), x: "1" }).success).toBe(
      false,
    );
    for (const sha256 of ["A".repeat(64), "a".repeat(63)])
      expect(
        EvidencePackFile.safeParse({ ...file("summary.pdf", "summary"), sha256 }).success,
      ).toBe(false);
  });

  it("refuses an unsorted list and a path twice", () => {
    expect(ok(manifest({ files: [...privateFiles].reverse() }))).toBe(false);
    expect(ok(manifest({ files: [privateFiles[0], privateFiles[0]] }))).toBe(false);
  });

  it("refuses lists against their audience", () => {
    expect(ok(manifest({ audience: "public" }))).toBe(false);
    for (const code of NOT_PUBLIC) {
      const pub = privateFiles.filter((f) => !NOT_PUBLIC.includes(f.meaning) || f.meaning === code);
      expect(ok(manifest({ audience: "public", files: pub })), code).toBe(false);
    }
    const withheld = privateFiles.map((f) =>
      f.meaning === "snapshot" ? file(f.path, "snapshot", true) : f,
    );
    expect(ok(manifest({ files: withheld }))).toBe(false);
    expect(ok(manifest({ audience: "private_withheld" }))).toBe(false);
    const pub = privateFiles.filter((f) => !NOT_PUBLIC.includes(f.meaning));
    // v1 allows a public list for a verification; it is signed only once its public page ships
    expect(ok(manifest({ receipt_kind: "verification", audience: "public", files: pub }))).toBe(
      true,
    );
  });

  it("refuses another key, another schema and an upper-case id", () => {
    expect(ok({ ...manifest(), extra: "x" })).toBe(false);
    expect(ok(manifest({ schema: "levyrail.evidence_pack_manifest.v2" }))).toBe(false);
    expect(ok(manifest({ receipt_id: ID.toUpperCase() }))).toBe(false);
  });
});

describe("levyrail.evidence_pack.v1 (ADR-034 §4.2)", () => {
  const payload = {
    iss: "https://api.levyrail.com",
    schema: "levyrail.evidence_pack.v1",
    receipt_kind: "verification",
    receipt_id: ID,
    audience: "private_withheld",
    files_sha256: H,
    file_count: "11",
  };

  it("accepts exactly the seven strings", () => {
    expect(EvidencePackPayload.safeParse(payload).success).toBe(true);
  });

  it("refuses another key, a number count and a leading zero; allows a public verification", () => {
    expect(EvidencePackPayload.safeParse({ ...payload, signed_at: "x" }).success).toBe(false);
    expect(EvidencePackPayload.safeParse({ ...payload, file_count: 11 }).success).toBe(false);
    expect(EvidencePackPayload.safeParse({ ...payload, file_count: "011" }).success).toBe(false);
    expect(EvidencePackPayload.safeParse({ ...payload, audience: "public" }).success).toBe(true);
    for (const files_sha256 of ["A".repeat(64), "a".repeat(63)])
      expect(EvidencePackPayload.safeParse({ ...payload, files_sha256 }).success).toBe(false);
  });

  it("caps the JWS at the longest one: this header, a 16 KiB payload and a signature", () => {
    const b64 = (n: number) => Buffer.alloc(n).toString("base64url").length;
    const header = JSON.stringify({
      alg: "EdDSA",
      kid: "lr-202612-0123abcd",
      typ: EVIDENCE_PACK_JWS_TYP,
    });
    expect(MAX_EVIDENCE_PACK_JWS).toBe(b64(header.length) + 1 + b64(16384) + 1 + b64(64));
  });

  it("names the header, the cap and the ten results of §4.2", () => {
    expect(EVIDENCE_PACK_JWS_TYP).toBe("levyrail-pack+jws");
    expect(MAX_EVIDENCE_PACK_JWS).toBe(22025);
    expect([...EVIDENCE_PACK_RESULTS].sort()).toEqual(
      [
        "valid",
        "valid_key_retired",
        "unsigned",
        "key_revoked",
        "unknown_kid",
        "invalid_signature",
        "malformed",
        "wrong_issuer",
        "manifest_mismatch",
        "file_mismatch",
      ].sort(),
    );
  });
});

describe("the manifest's totals (ADR-034 §4.2, amended 25/12)", () => {
  const many = (n: number, size = "12") =>
    Array.from({ length: n }, (_, i) => ({
      path: `evidence/f${String(i).padStart(5, "0")}.json`,
      meaning: "evidence",
      size,
      sha256: H,
    }));
  it("holds at most 10 000 entries", () => {
    expect(ok(manifest({ files: many(10_000) }))).toBe(true);
    expect(ok(manifest({ files: many(10_001) }))).toBe(false);
  });
  it("lists at most 10 times 25 MiB in all", () => {
    const max = String(25 * 1024 * 1024);
    expect(ok(manifest({ files: many(10, max) }))).toBe(true);
    expect(
      ok(
        manifest({
          files: [
            ...many(10, max),
            ...many(1).map((f) => ({ ...f, path: "evidence/z.json", size: "1" })),
          ],
        }),
      ),
    ).toBe(false);
  });
});
