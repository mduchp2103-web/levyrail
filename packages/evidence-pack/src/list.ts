import { createHash } from "node:crypto";
import { canonicalBytes } from "@levyrail/sdk";

/** The pack's largest size, and so the largest file in it: 25 MiB (ADR-034 §4.1). */
export const MAX_PACK_BYTES = 25 * 1024 * 1024;
/** The ZIP's entries, `manifest.json` and `manifest.jws` among them. */
export const MAX_PACK_FILES = 10_000;
/**
 * What one file costs the ZIP beside its data and twice its name: both headers. And room for
 * `manifest.jws` (a verifier takes at most 22036 characters), its own headers and the end record.
 */
const ZIP_ENTRY = 30 + 46;
const ZIP_ROOM = 32 * 1024;

export interface PackOf {
  readonly kind: "action" | "verification";
  /** The action's or the verification's id, lower case. */
  readonly receiptId: string;
  readonly audience: "private" | "private_withheld" | "public";
}

/** The codes of v1 this builder writes; `recheck_receipt` comes with re-checks. */
export type PackMeaning =
  | "readme"
  | "receipt"
  | "receipt_signature"
  | "public_keys"
  | "merkle_inclusion"
  | "merkle_root"
  | "timestamp_token"
  | "evidence"
  | "snapshot"
  | "confirmation"
  | "summary";

export interface PackFile {
  readonly path: string;
  readonly meaning: PackMeaning;
  readonly data: Uint8Array;
}

export interface ListedFile {
  readonly path: string;
  readonly meaning: PackMeaning;
  readonly size: string | null;
  readonly sha256: string | null;
}

export interface PackList {
  /** `manifest.json`'s bytes. */
  readonly manifest: Uint8Array;
  readonly listed: readonly ListedFile[];
  /** The files that go in the ZIP, in the list's order: a withheld one is not among them. */
  readonly files: readonly PackFile[];
}

/** The pack is over a limit of ADR-034 §4.1 or §4.2; the API answers `413 pack_too_large`. */
export class PackTooLargeError extends Error {
  override readonly name = "PackTooLargeError";
}

const NOT_PUBLIC: readonly PackMeaning[] = ["evidence", "snapshot"];
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const byPath = (a: PackFile, b: PackFile): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

const DAY = "\\d{4}-\\d{2}-\\d{2}";
const CHECK = "[a-z][a-z0-9_]{0,63}";
/** The only paths each code may name (ADR-034 §4.2): a verifier calls a pack with another one malformed. */
const PATHS: Readonly<Record<PackMeaning, RegExp>> = {
  readme: /^README\.txt$/,
  receipt: /^receipt\.json$/,
  receipt_signature: /^receipt\.jws$/,
  public_keys: /^jwks\.json$/,
  merkle_inclusion: new RegExp(`^anchors/${DAY}\\.json$`),
  merkle_root: new RegExp(`^anchors/${DAY}\\.root$`),
  timestamp_token: new RegExp(`^anchors/${DAY}\\.tst$`),
  evidence: new RegExp(`^evidence/${CHECK}\\.json$`),
  snapshot: new RegExp(`^snapshot/${CHECK}\\.json$`),
  confirmation: /^confirmations\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.jws$/,
  summary: /^summary\.pdf$/,
};

/** `anchors/<day>.…` of a day that exists: a verifier and the database refuse another. */
const onADay = (path: string): boolean => {
  const day = path.slice("anchors/".length, "anchors/".length + 10);
  const at = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(day);
};

/** The entries of the list. A `private_withheld` list withholds every snapshot, whoever built it. */
const listFiles = (of: PackOf, files: readonly PackFile[]): ListedFile[] =>
  files.map(({ path, meaning, data }) => {
    if (of.audience === "public" && NOT_PUBLIC.includes(meaning))
      throw new Error(`a public pack holds no ${meaning}`);
    if (of.audience === "private_withheld" && meaning === "snapshot")
      return { path, meaning, size: null, sha256: null };
    return {
      path,
      meaning,
      size: String(data.length),
      sha256: createHash("sha256").update(data).digest("hex"),
    };
  });

/**
 * The list of these files, in any order: `manifest.json` (ADR-034 §4.2), the RFC 8785 form of the
 * object. The same files give the same bytes. A receipt id of another form, a path twice, one its code may
 * not name, or a file the audience may not have, throws.
 *
 * Every list this gives fits a ZIP of 25 MiB with its signature, since an entry is never longer than its
 * file: a list is never signed that no download could hold. So the files may add up to about 25 MiB before
 * they are compressed; a verifier takes ten times that.
 */
export const packList = (of: PackOf, files: readonly PackFile[]): PackList => {
  if (!UUID.test(of.receiptId)) throw new Error("a receipt id is a lower-case UUID");
  const sorted = [...files].sort(byPath);
  sorted.forEach((f, i) => {
    // The path is not in the error: it could be a tenant's text.
    if (!PATHS[f.meaning].test(f.path) || (f.path.startsWith("anchors/") && !onADay(f.path)))
      throw new Error(`not a path of ${f.meaning}`);
    if (f.path === sorted[i - 1]?.path) throw new Error(`${f.path} is in the pack twice`);
  });
  // Before any file is hashed; a withheld one counts too, since it was read.
  const zipped = sorted.reduce(
    (n, f) => n + f.data.length + ZIP_ENTRY + 2 * f.path.length,
    ZIP_ROOM,
  );
  const tooLarge = () => new PackTooLargeError("the pack is over a limit of its list");
  if (sorted.length > MAX_PACK_FILES - 2 || zipped > MAX_PACK_BYTES) throw tooLarge();
  const listed = listFiles(of, sorted);
  const kept = sorted.filter((_, i) => listed[i]?.size !== null);
  const manifest = canonicalBytes({
    schema: "levyrail.evidence_pack_manifest.v1",
    receipt_kind: of.kind,
    receipt_id: of.receiptId,
    audience: of.audience,
    files: listed,
  });
  if (zipped + manifest.length > MAX_PACK_BYTES) throw tooLarge();
  return { manifest, listed, files: kept };
};

/**
 * The summary's `/ID` (ADR-034 §4.3): the sha256 of the list without the summary itself, so the same
 * rows give the same PDF.
 */
export const summaryId = (of: PackOf, listed: readonly ListedFile[]): string =>
  createHash("sha256")
    .update(
      canonicalBytes({
        audience: of.audience,
        files: listed.filter((f) => f.meaning !== "summary"),
        receipt_id: of.receiptId,
        receipt_kind: of.kind,
      }),
    )
    .digest("hex");
