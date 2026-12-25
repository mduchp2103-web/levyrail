// The forms of an evidence pack's list, `manifest.json`, and of the payload that signs it (ADR-034
// §4.2): the same checks as the contract (packages/contracts/src/api/evidence-pack.ts), plus the
// bytes. Both are closed: any other key, code or path is refused.
import { isDate } from "../anchor/proof.js";
import { canonicalBytes } from "../receipt/canonicalize.js";
import { payloadForms as f } from "../receipt/payload.js";
import type { CheckedPayload } from "../receipt/verify.js";
import { isPackPath, MAX_ENTRIES, MAX_PACK_BYTES } from "./zip.js";

export const EVIDENCE_PACK_V1 = "levyrail.evidence_pack.v1";
export const EVIDENCE_PACK_MANIFEST_V1 = "levyrail.evidence_pack_manifest.v1";
/** What a list may add up to: ten times the pack (ADR-034 §4.2). */
const MAX_LISTED_BYTES = 10 * MAX_PACK_BYTES;

export type EvidencePackKind = "action" | "verification";
export type EvidencePackAudience = "private" | "private_withheld" | "public";
const KINDS = ["action", "verification"];
const AUDIENCES = ["private", "private_withheld", "public"];

/** One entry of the list. `size` and `sha256` are both `null` for a withheld `snapshot/` file. */
export interface EvidencePackFile {
  readonly path: string;
  readonly meaning: string;
  readonly size: string | null;
  readonly sha256: string | null;
}

export interface EvidencePackManifest {
  readonly schema: typeof EVIDENCE_PACK_MANIFEST_V1;
  readonly receipt_kind: EvidencePackKind;
  readonly receipt_id: string;
  readonly audience: EvidencePackAudience;
  readonly files: readonly EvidencePackFile[];
}

/** The signed payload of `manifest.jws`: exactly these seven strings. */
export interface EvidencePackPayload {
  readonly iss: string;
  readonly schema: typeof EVIDENCE_PACK_V1;
  readonly receipt_kind: EvidencePackKind;
  readonly receipt_id: string;
  readonly audience: EvidencePackAudience;
  readonly files_sha256: string;
  readonly file_count: string;
}

const SIZE = /^(0|[1-9][0-9]{0,7})$/;
const LABEL = "[a-z][a-z0-9_]{0,63}";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const PERIOD = "([0-9]{4}-[0-9]{2}-[0-9]{2})";
/** The closed meanings, each with the only paths it may name; a group is an ADR-023 period. */
const MEANINGS = new Map<unknown, RegExp>([
  ["readme", /^README\.txt$/],
  ["receipt", /^receipt\.json$/],
  ["receipt_signature", /^receipt\.jws$/],
  ["public_keys", /^jwks\.json$/],
  ["merkle_inclusion", new RegExp(`^anchors/${PERIOD}\\.json$`)],
  ["merkle_root", new RegExp(`^anchors/${PERIOD}\\.root$`)],
  ["timestamp_token", new RegExp(`^anchors/${PERIOD}\\.tst$`)],
  ["evidence", new RegExp(`^evidence/${LABEL}\\.json$`)],
  ["snapshot", new RegExp(`^snapshot/${LABEL}\\.json$`)],
  ["recheck_receipt", new RegExp(`^rechecks/${UUID}/receipt\\.(?:json|jws)$`)],
  ["confirmation", new RegExp(`^confirmations/${UUID}\\.jws$`)],
  ["summary", /^summary\.pdf$/],
]);
const NOT_PUBLIC = ["evidence", "snapshot", "recheck_receipt"];

const readFile = (v: unknown, at: string, audience: string): EvidencePackFile => {
  const e = f.exact(v, at, ["path", "meaning", "size", "sha256"]);
  const { path, meaning, size, sha256 } = e;
  const named = typeof path === "string" ? MEANINGS.get(meaning)?.exec(path) : undefined;
  if (typeof path !== "string" || !isPackPath(path) || named === undefined || named === null)
    throw new f.Bad(`${at}.path`, "not a path of its meaning");
  if (named[1] !== undefined && !isDate(named[1])) throw new f.Bad(`${at}.path`, "no such date");
  if (audience === "public" && NOT_PUBLIC.includes(meaning as string))
    throw new f.Bad(at, "not in a public pack");
  // A `private_withheld` list withholds every snapshot; nothing else is ever withheld.
  if (meaning === "snapshot" && audience === "private_withheld") {
    if (size !== null || sha256 !== null) throw new f.Bad(at, "a snapshot is withheld here");
  } else {
    if (Number(f.text(size, `${at}.size`, SIZE)) > MAX_PACK_BYTES)
      throw new f.Bad(`${at}.size`, "over 25 MiB");
    f.text(sha256, `${at}.sha256`, f.HASH);
  }
  return e as unknown as EvidencePackFile;
};

const read = (v: unknown): EvidencePackManifest => {
  const m = f.exact(v, "$", ["schema", "receipt_kind", "receipt_id", "audience", "files"]);
  f.oneOf(m["schema"], "$.schema", [EVIDENCE_PACK_MANIFEST_V1]);
  f.oneOf(m["receipt_kind"], "$.receipt_kind", KINDS);
  f.text(m["receipt_id"], "$.receipt_id", f.UUID);
  const audience = f.oneOf(m["audience"], "$.audience", AUDIENCES);
  const files = m["files"];
  if (!Array.isArray(files)) throw new f.Bad("$.files", "not an array");
  let listed = 0;
  let before = "";
  files.forEach((x: unknown, i) => {
    const e = readFile(x, `$.files[${String(i)}]`, audience);
    listed += Number(e.size); // null, for a withheld file, adds 0
    // Byte-wise order: every path is ASCII, so UTF-16 code units compare as bytes.
    if (!(before < e.path)) throw new f.Bad(`$.files[${String(i)}]`, "out of order, or twice");
    before = e.path;
  });
  if (listed > MAX_LISTED_BYTES) throw new f.Bad("$.files", "over 10 times 25 MiB listed");
  return v as EvidencePackManifest;
};

const countOf = (b: Uint8Array, byte: number): number => b.reduce((n, x) => n + +(x === byte), 0);

/** The list in these bytes, when they are exactly the RFC 8785 form of one; otherwise why not. */
export const readManifest = (raw: Uint8Array): EvidencePackManifest | string => {
  // A list has one array, one object per entry besides its own, and at most four members in each:
  // more is refused before a parser builds millions of values. No value of a list holds a comma.
  if (
    countOf(raw, 0x5b) !== 1 ||
    countOf(raw, 0x7b) > MAX_ENTRIES + 1 ||
    countOf(raw, 0x2c) > 4 * (MAX_ENTRIES + 1)
  )
    return "not a list of files";
  if (raw.some((b) => b > 0x7f)) return "not ASCII";
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return "not JSON";
  }
  try {
    const m = read(value);
    const form = canonicalBytes(m);
    // Also refuses a duplicate key, which JSON.parse merges.
    return form.length === raw.length && form.every((b, i) => b === raw[i]) ? m : "not RFC 8785";
  } catch (e) {
    if (e instanceof f.Bad) return `${e.path}: ${e.problem}`;
    throw e;
  }
};

const parsePayload = (v: unknown): EvidencePackPayload => {
  const p = f.exact(v, "$", [
    "iss",
    "schema",
    "receipt_kind",
    "receipt_id",
    "audience",
    "files_sha256",
    "file_count",
  ]);
  f.oneOf(p["schema"], "$.schema", [EVIDENCE_PACK_V1]);
  if (f.text(p["iss"], "$.iss", f.ISSUER).length > 8 + 253 + 6)
    throw new f.Bad("$.iss", "too long");
  f.oneOf(p["receipt_kind"], "$.receipt_kind", KINDS);
  f.text(p["receipt_id"], "$.receipt_id", f.UUID);
  f.oneOf(p["audience"], "$.audience", AUDIENCES);
  f.text(p["files_sha256"], "$.files_sha256", f.HASH);
  f.text(p["file_count"], "$.file_count", SIZE);
  return v as EvidencePackPayload;
};

/**
 * Checks that `value` (already parsed from JSON) is a `levyrail.evidence_pack.v1` payload with
 * exactly its keys and forms (ADR-034 §4.2). The verifier checks the issuer, the list and the bytes.
 */
export const checkEvidencePackPayload = (
  value: unknown,
): CheckedPayload<EvidencePackPayload> & { readonly path?: string } => {
  try {
    return { ok: true, payload: parsePayload(value) };
  } catch (e) {
    if (e instanceof f.Bad) return { ok: false, path: e.path };
    throw e;
  }
};
