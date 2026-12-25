// Off-line verification of an evidence pack (ADR-034 §4.2, §4.4): the ZIP, its list `manifest.json`,
// the signature over that list in `manifest.jws`, and every file against its entry. The keys come
// from outside the pack: its own `jwks.json` could hold anyone's key and is never read here. No
// network. The steps run in the ADR's order, and the first failure is the result: never an
// exception for a bad pack.
import { canonicalBytes } from "../receipt/canonicalize.js";
import { LEVYRAIL_ISSUER, verifyCompact, type KindVerdict } from "../receipt/verify.js";
import {
  checkEvidencePackPayload,
  readManifest,
  type EvidencePackAudience,
  type EvidencePackKind,
  type EvidencePackPayload,
} from "./manifest.js";
import { MAX_PACK_BYTES, openPack, type PackZip } from "./zip.js";

const TYP = "levyrail-pack+jws";
/** A 16 KiB payload with this kind's header and a 64-byte signature, in base64url (ADR-034 §4.2). */
const MAX_JWS = 22025;

/** ADR-018 §6's results for `manifest.jws`, and the pack's own (ADR-034 §4.2). */
export type EvidencePackResult =
  | "valid"
  | "valid_key_retired"
  | "unsigned"
  | "key_revoked"
  | "unknown_kid"
  | "invalid_signature"
  | "malformed"
  | "wrong_issuer"
  | "manifest_mismatch"
  | "file_mismatch";

export interface EvidencePackVerdict {
  /**
   * `valid` and `valid_key_retired`: Levyrail's key signed exactly this list of files, and every
   * file is the one listed. It says nothing of the receipt inside (`verifyEvidencePackProofs`
   * does), does not date the list, and does not show that it is the latest: an older pack, without
   * a later confirmation or withdrawal, still verifies. `unsigned` is never a pass: the files match
   * a list that nobody signed.
   */
  readonly result: EvidencePackResult;
  /**
   * Who the list says it is for; signed only for `valid` and `valid_key_retired`. `null` when the
   * ZIP, its list or an entry's data failed.
   */
  readonly audience: EvidencePackAudience | null;
  /**
   * What `manifest.jws` gave alone, so `valid` here can sign another list or stand beside a changed
   * file: only `result` says whether the pack holds. `null` when there is none, or the pack failed
   * before it.
   */
  readonly signature: KindVerdict<EvidencePackPayload> | null;
  /** The signed payload: only for `valid` and `valid_key_retired`. */
  readonly payload?: EvidencePackPayload;
  /** The listed paths, withheld ones left out: only for those two and `unsigned`. */
  readonly files?: readonly string[];
  /** For a reader, what failed; not a code, and its text may change. */
  readonly problem?: string;
}

export interface VerifyEvidencePackOptions {
  /** The receipt the caller expects (required): a pack of another one is `malformed`. */
  readonly expectedKind: EvidencePackKind;
  /** The receipt's id, in lower case as in the list. */
  readonly expectedReceiptId: string;
  /** The issuer to trust; both the JWKS's `issuer` and the payload's `iss` must equal it. */
  readonly expectedIssuer?: string;
}

/** The caller's options, read once: a getter could answer differently on a second read. */
export interface Expected {
  readonly kind: EvidencePackKind;
  readonly id: string;
  readonly issuer: string;
}
export const expectedOf = (options: VerifyEvidencePackOptions): Expected => {
  const o = options as Partial<VerifyEvidencePackOptions> | null | undefined;
  const [kind, id, issuer] = [o?.expectedKind, o?.expectedReceiptId, o?.expectedIssuer];
  if (kind !== "action" && kind !== "verification")
    throw new TypeError("expectedKind must be action or verification");
  if (typeof id !== "string") throw new TypeError("expectedReceiptId is required");
  return { kind, id, issuer: issuer ?? LEVYRAIL_ISSUER };
};

const sha256 = async (b: Uint8Array): Promise<string> => {
  const hash = await globalThis.crypto.subtle.digest("SHA-256", b as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(hash), (x) => x.toString(16).padStart(2, "0")).join("");
};

/** A copy of the bytes, or why there is none. By tag, not `instanceof`: a frame has its own class. */
const bytesOf = (x: unknown): Uint8Array | string => {
  try {
    if (ArrayBuffer.isView(x) && Object.prototype.toString.call(x) === "[object Uint8Array]") {
      if (x.byteLength > MAX_PACK_BYTES) return "the pack is over 25 MiB";
      const copy = new Uint8Array(x as Uint8Array);
      if (copy.length > 0) return copy;
    }
  } catch {
    // a detached buffer, or a hostile subclass
  }
  return "the pack is not bytes";
};

export interface CheckedPack {
  readonly verdict: EvidencePackVerdict;
  /** The opened ZIP, only when the list holds: `valid`, `valid_key_retired` or `unsigned`. */
  readonly zip?: PackZip;
}

/** The verdict, with the opened ZIP for the proofs; not exported from the package. */
export const checkPack = async (
  pack: unknown,
  jwks: unknown,
  expected: Expected,
): Promise<CheckedPack> => {
  // Step 1: the ZIP and the list.
  const malformed = (problem: string): CheckedPack => ({
    verdict: { result: "malformed", audience: null, signature: null, problem },
  });
  // A private copy: the caller's bytes changing while this awaits cannot reach the verdict.
  const bytes = bytesOf(pack);
  if (typeof bytes === "string") return malformed(bytes);
  const zip = openPack(bytes);
  if (typeof zip === "string") return malformed(zip);
  const raw = zip.read("manifest.json", MAX_PACK_BYTES);
  const jws = zip.read("manifest.jws", MAX_JWS);
  if (!(raw instanceof Uint8Array)) return malformed("manifest.json is missing or unreadable");
  if (jws === "broken") return malformed("manifest.jws is unreadable");
  const manifest = readManifest(raw);
  if (typeof manifest === "string") return malformed(`manifest.json: ${manifest}`);
  if (manifest.receipt_kind !== expected.kind || manifest.receipt_id !== expected.id)
    return malformed("the pack is of another receipt");
  // An entry whose data is not what its headers say is a ZIP refusal, so it comes before the
  // signature; whether the bytes are the listed ones is step 4's result.
  const listed = manifest.files.filter((e) => e.size !== null);
  let differs: string | undefined;
  for (const { path, size, sha256: hash } of listed) {
    // another size is not the listed file: step 4's result, and its data is not read
    const body = zip.size(path) === Number(size) ? zip.read(path, Number(size)) : undefined;
    if (body === "broken") return malformed(`${path} is not what its ZIP headers say`);
    const same = body instanceof Uint8Array && (await sha256(body)) === hash;
    if (!same) differs ??= path;
  }

  const { audience } = manifest;
  let signature: KindVerdict<EvidencePackPayload> | null = null;
  const failed = (result: EvidencePackResult, problem?: string): CheckedPack => ({
    verdict: { result, audience, signature, ...(problem === undefined ? {} : { problem }) },
  });
  if (jws !== undefined) {
    // Step 2: ADR-018 §6. Each byte is one character: any but a compact JWS's is `malformed`, as
    // is one over the cap, which is not even unpacked.
    signature = await verifyCompact(
      jws === "long" ? "" : String.fromCharCode(...jws),
      jwks,
      expected.issuer,
      { typ: TYP, maxJws: MAX_JWS, asciiOnly: true, check: checkEvidencePackPayload },
    );
    const p = signature.payload;
    if (p === undefined) return failed(signature.result);
    // Step 3: the payload signs this list.
    if (
      p.receipt_kind !== manifest.receipt_kind ||
      p.receipt_id !== manifest.receipt_id ||
      p.audience !== audience ||
      p.file_count !== String(manifest.files.length) ||
      p.files_sha256 !== (await sha256(canonicalBytes(manifest.files)))
    )
      return failed("manifest_mismatch", "the list is not the signed one");
  }

  // Step 4: each file is the listed one, and there is no other (a withheld one included).
  const known = new Set(["manifest.json", "manifest.jws", ...listed.map((e) => e.path)]);
  const extra = zip.names.find((n) => !known.has(n));
  if (extra !== undefined) return failed("file_mismatch", `${extra} is not a listed file`);
  if (differs !== undefined) return failed("file_mismatch", `${differs} is not the listed file`);

  // Step 5.
  const files = listed.map((e) => e.path);
  if (signature?.payload === undefined)
    return { verdict: { result: "unsigned", audience, signature: null, files }, zip };
  const { result, payload } = signature;
  return { verdict: { result, audience, signature, payload, files }, zip };
};

/**
 * Verifies an evidence pack (ADR-034 §4.2) with a saved JWKS, off-line, for the receipt the caller
 * expects. In order, the first failure being the result: the ZIP and `manifest.json` (`malformed`);
 * `manifest.jws`, when there is one, as ADR-018 §6; the signed payload against the list
 * (`manifest_mismatch`); each file against its entry (`file_mismatch`). Then `unsigned`, `valid` or
 * `valid_key_retired`. `jwks` is the issuer's live key set or one the caller pinned, never the
 * pack's own `jwks.json`; do not change it before the promise settles.
 */
export const verifyEvidencePack = async (
  pack: Uint8Array,
  jwks: unknown,
  options: VerifyEvidencePackOptions,
): Promise<EvidencePackVerdict> => (await checkPack(pack, jwks, expectedOf(options))).verdict;
