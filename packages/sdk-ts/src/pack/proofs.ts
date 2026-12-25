// What an evidence pack's own proofs say (ADR-034 §4.2, §4.4), each with its own verifier and its own
// result, whatever the pack's: the signatures of `receipt.jws`, the confirmations, and the entries
// of `anchors/<period>.json` against that period's root file. Only for a pack whose list holds, with
// the same outside keys. No network, no chain, and no timestamp token (DSS's work, §4.4).
import {
  jwsLabels,
  kindOfSchema,
  namesLabels,
  parseEntryOf,
  verifyAnchorProof,
  type AnchorKind,
  type JwsLabels,
} from "../anchor/proof.js";
import { canonicalBytes } from "../receipt/canonicalize.js";
import { verifyConfirmation, type ConfirmationVerdict } from "../receipt/confirmation.js";
import { verifyVerificationReceipt, type VerificationVerdict } from "../receipt/verification.js";
import { verifyReceipt, type SignatureVerdict } from "../receipt/verify.js";
import {
  checkPack,
  expectedOf,
  type EvidencePackVerdict,
  type Expected,
  type VerifyEvidencePackOptions,
} from "./verify.js";
import { MAX_PACK_BYTES } from "./zip.js";

// This library's bounds, beside the ADR's 1000 entries: a few kilobytes of ZIP can inflate to
// millions of lines or objects, each of which would cost work and a result.
const MAX_LINES = 64;
/** That many of the longest JWS (a confirmation's, 22036 characters), each with its line feed. */
const MAX_LINES_BYTES = MAX_LINES * (22036 + 1);
/** More than 1000 of the largest entries. */
const MAX_ANCHORS_BYTES = 4 * 1024 * 1024;
/** Objects and arrays in one anchor file: 1000 entries, each with its path and four chains, fit. */
const MAX_ANCHORS_NODES = 10_000;
/** Anchor results, and confirmation lines, over a whole pack; a file past it is one result. */
const MAX_ROWS = 4096;
/** The cap of a receipt's `anchors[]`: a file with more is `too_many` (ADR-034 §4.2). */
const MAX_FILE_ENTRIES = 1000;
/** Proofs tried over a whole pack, a bound of this library's: what is left is `too_many` too. */
const MAX_TRIES = 4096;
/** The results that say something of the period's root file. */
const USES_ROOT: readonly PackAnchorResult[] = ["included", "signature_not_valid", "root_mismatch"];
const ANCHORS = /^anchors\/(.+)\.json$/;
const CONFIRMATION = /^confirmations\/(.+)\.jws$/;
const RECHECK = /^rechecks\/[^/]+\/receipt\.jws$/;

/**
 * One anchor entry's result. `included`: the JWS on line `signature_index` is a leaf of the tree
 * whose root is the pack's root file, which dates nothing by itself, and its signature holds.
 * `signature_not_valid`: the same leaf, but its signature does not hold. `malformed`: not an entry,
 * or one that names no JWS in the pack. `not_checked`: a verification's entry beside re-check
 * receipts, which are not read here. `too_many`: over a bound, not checked. Only `included` counts.
 */
export type PackAnchorResult =
  | "included"
  | "not_included"
  | "malformed"
  | "signature_not_valid"
  | "period_mismatch"
  | "root_mismatch"
  | "no_root"
  | "not_checked"
  | "too_many";

export interface PackAnchorCheck {
  readonly period: string;
  /** The entry's place in `anchors/<period>.json`; 0 when the result is the whole file's. */
  readonly index: number;
  readonly result: PackAnchorResult;
  /**
   * For `included` and `signature_not_valid`: the line, in `receipt.jws` or, when
   * `confirmation_id` is set, in that confirmation's file.
   */
  readonly signature_index: number | null;
  /** For a confirmation's entry: its id, when the pack has that confirmation's file. */
  readonly confirmation_id: string | null;
}

export interface PackConfirmationCheck {
  /** The id in the file's name, which the JWS must carry. */
  readonly confirmation_id: string;
  /** The line of the file, from 0: a re-signing adds one. */
  readonly line: number;
  readonly verdict: ConfirmationVerdict;
  /**
   * Whether it names the receipt content the pack holds: the version and payload hash of a line of
   * `receipt.jws` that verifies. `false` is a confirmation of other content, not a forgery; `null`
   * when it cannot be said, since the confirmation or every line fails.
   */
  readonly receipt_match: boolean | null;
}

export interface EvidencePackProofs {
  /** The list's verdict. The other fields are `null` when it does not hold. */
  readonly pack: EvidencePackVerdict;
  /** One result per line of `receipt.jws`; empty, which is no pass, when the pack has none. */
  readonly signatures: readonly (SignatureVerdict | VerificationVerdict)[] | null;
  readonly anchors: readonly PackAnchorCheck[] | null;
  readonly confirmations: readonly PackConfirmationCheck[] | null;
  /**
   * The files that match the list but whose content nothing here checked: `receipt.json` against
   * the signatures (`verifyReceiptSignatures` does that), `jwks.json`, timestamp tokens, evidence,
   * re-checks, the summary.
   */
  readonly not_checked: readonly string[] | null;
}

/** One entry per line; `null` for a blank line. Not ASCII, or over a bound, is one bad line. */
const linesOf = (raw: Uint8Array | undefined): readonly (string | null)[] => {
  if (raw === undefined || raw.length === 0) return [];
  if (raw.length > MAX_LINES_BYTES || raw.some((b) => b > 0x7f)) return [null];
  const lines = new TextDecoder().decode(raw).split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.length > MAX_LINES ? [null] : lines.map((line) => (line === "" ? null : line));
};

const signatureOf = async (
  line: string | null,
  jwks: unknown,
  { kind, id, issuer }: Expected,
): Promise<SignatureVerdict | VerificationVerdict> => {
  const jws = line ?? "";
  if (kind === "verification")
    return verifyVerificationReceipt(jws, jwks, {
      expectedVerificationId: id,
      expectedIssuer: issuer,
    });
  const v = await verifyReceipt(jws, jwks, { expectedIssuer: issuer });
  const said = v.payload ?? v.untrusted_payload;
  // A true signature of another action, of this org or another, is not this receipt's.
  return said !== undefined && said.action_id !== id ? { result: "malformed", kid: v.kid } : v;
};

/** The version and payload hash, as a confirmation names them (ADR-034 §3.3). */
const contentOf = async (payload: object): Promise<string> => {
  const bytes = canonicalBytes(payload) as Uint8Array<ArrayBuffer>;
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  const version = "receipt_version" in payload ? String(payload.receipt_version) : "1";
  return `${version}:${Array.from(hash, (x) => x.toString(16).padStart(2, "0")).join("")}`;
};

const confirmationOf = async (
  id: string,
  line: number,
  jws: string | null,
  jwks: unknown,
  expected: Expected,
  contents: ReadonlySet<string>,
): Promise<PackConfirmationCheck> => {
  const v = await verifyConfirmation(jws ?? "", jwks, {
    expectedConfirmationId: id,
    expectedIssuer: expected.issuer,
  });
  const said = v.payload ?? v.untrusted_payload;
  const other =
    said !== undefined && (said.receipt_kind !== expected.kind || said.receipt_id !== expected.id);
  const verdict: ConfirmationVerdict = other
    ? { result: "malformed", kid: v.kid, status_not_checked: true }
    : v;
  const p = verdict.payload;
  const receipt_match =
    p === undefined || contents.size === 0
      ? null
      : contents.has(`${String(p.receipt_version)}:${p.receipt_payload_sha256}`);
  return { confirmation_id: id, line, verdict, receipt_match };
};

/** The JSON array in these bytes, or `null`; one with a repeated key, which JSON.parse would merge,
 * is refused: outside strings, the text has one colon for each member. */
const arrayOf = (raw: Uint8Array): unknown[] | null => {
  let text: string;
  let value: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(value)) return null;
  let members = 0;
  const rest: unknown[] = [value];
  while (rest.length > 0) {
    const v = rest.pop();
    if (typeof v !== "object" || v === null) continue;
    const inner: unknown[] = Object.values(v);
    if (!Array.isArray(v)) members += inner.length;
    for (const x of inner) rest.push(x);
  }
  let colons = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') quoted = !quoted;
    else if (quoted && c === "\\") i++;
    else if (!quoted && c === ":") colons++;
  }
  return colons === members ? (value as unknown[]) : null;
};

/** The entries of an anchor file, or the one result of the whole file. */
const entriesOf = (raw: Uint8Array): unknown[] | "malformed" | "too_many" => {
  if (raw.length > MAX_ANCHORS_BYTES) return "too_many";
  let nodes = 0;
  for (const b of raw) if (b === 0x5b || b === 0x7b) nodes++;
  if (nodes > MAX_ANCHORS_NODES) return "too_many";
  const entries = arrayOf(raw);
  if (entries === null) return "malformed";
  return entries.length > MAX_FILE_ENTRIES ? "too_many" : entries;
};

/** One JWS of the pack an anchor entry can name: its line and labels, and whether it verifies. */
interface Leaf {
  readonly jws: string;
  readonly index: number;
  readonly labels: JwsLabels;
  readonly holds: boolean;
}
/** Two equal lines are one leaf. */
const leavesOf = (
  lines: readonly (string | null)[],
  verdicts: readonly { readonly payload?: unknown }[],
): Leaf[] =>
  lines.flatMap((jws, index): Leaf[] => {
    if (jws === null || lines.indexOf(jws) !== index) return [];
    const labels = jwsLabels(jws);
    // only `valid` and `valid_key_retired` carry a payload
    return labels === null
      ? []
      : [{ jws, index, labels, holds: verdicts[index]?.payload !== undefined }];
  });

/** The pack's JWS, by where they are. */
interface Leaves {
  readonly kind: Expected["kind"];
  readonly receipt: readonly Leaf[];
  readonly confirmations: ReadonlyMap<string, readonly Leaf[]>;
  readonly rechecks: boolean;
}
/** Those of the entry's kind, with the confirmation's id for one; none, for a kind not in the pack. */
const poolOf = (
  kind: AnchorKind,
  entry: unknown,
  all: Leaves,
): [readonly Leaf[], string | null] => {
  if (kind !== "confirmation")
    return [(kind === "receipt") === (all.kind === "action") ? all.receipt : [], null];
  const id = (entry as { confirmation_id?: unknown }).confirmation_id;
  const own = typeof id === "string" ? all.confirmations.get(id) : undefined;
  return own === undefined ? [[], null] : [own, id as string];
};

const anchorOf = async (
  entry: unknown,
  period: string,
  all: Leaves,
  root: Uint8Array | undefined,
  tries: { left: number },
): Promise<Omit<PackAnchorCheck, "period" | "index">> => {
  const kind = kindOfSchema((entry as { schema?: unknown } | null)?.schema);
  const [pool, confirmation_id] = kind === null ? [[], null] : poolOf(kind, entry, all);
  const not = (result: PackAnchorResult) => ({ result, signature_index: null, confirmation_id });
  if (kind === "verification" && all.kind === "action" && all.rechecks) return not("not_checked");
  const a = kind === null ? null : parseEntryOf(entry, kind);
  if (kind === null || a === null) return not("malformed");
  const named = pool.filter((l) => namesLabels(a, l.labels));
  if (named.length === 0) return not("malformed");
  if (named.length > tries.left) return not("too_many");
  tries.left -= named.length;
  let result: PackAnchorResult = "malformed";
  for (const { jws, index, holds } of named) {
    const proof = await verifyAnchorProof(jws, entry, { kind });
    if (proof.result === "not_included") result = "not_included";
    if (proof.result !== "included") continue;
    if (proof.period !== period) return not("period_mismatch");
    if (root === undefined) return not("no_root");
    const hex = Array.from(root.subarray(0, 33), (b) => b.toString(16).padStart(2, "0")).join("");
    if (hex !== proof.root) return not("root_mismatch");
    // a caller checks both (ADR-023 §4.2): an anchor never makes up for a signature that fails
    const included = holds ? "included" : "signature_not_valid";
    return { result: included, signature_index: index, confirmation_id };
  }
  return not(result);
};

/**
 * Runs `verifyEvidencePack` and, only when the pack's list holds (`valid`, `valid_key_retired` or
 * `unsigned`), checks each proof in it: every line of `receipt.jws` (a signature of another receipt
 * is `malformed`), every line of each confirmation, and every anchor entry, by its own schema and
 * against the pack's JWS it names, from the leaf to the bytes of `anchors/<period>.root` (ADR-023
 * §4.2). An anchor never turns an invalid signature into a valid one, and reading the chain or the
 * timestamp is the caller's next step.
 */
export const verifyEvidencePackProofs = async (
  pack: Uint8Array,
  jwks: unknown,
  options: VerifyEvidencePackOptions,
): Promise<EvidencePackProofs> => {
  const expected = expectedOf(options);
  const { verdict, zip } = await checkPack(pack, jwks, expected);
  if (zip === undefined)
    return {
      pack: verdict,
      signatures: null,
      anchors: null,
      confirmations: null,
      not_checked: null,
    };
  const checked = new Set<string>();
  /** A file's bytes: `checkPack` has read each one whole, so it is here or it is not in the pack. */
  const bytes = (name: string): Uint8Array | undefined => {
    const body = zip.read(name, MAX_PACK_BYTES);
    return body instanceof Uint8Array ? body : undefined;
  };
  const file = (name: string): Uint8Array | undefined => {
    const body = bytes(name);
    if (body !== undefined) checked.add(name);
    return body;
  };

  const lines = linesOf(file("receipt.jws"));
  const signatures: (SignatureVerdict | VerificationVerdict)[] = [];
  for (const line of lines) signatures.push(await signatureOf(line, jwks, expected));
  const contents = new Set<string>();
  for (const { payload } of signatures)
    if (payload !== undefined) contents.add(await contentOf(payload));

  const names = [...zip.names].sort();
  const confirmations: PackConfirmationCheck[] = [];
  const confirmationLeaves = new Map<string, readonly Leaf[]>();
  for (const name of names) {
    const id = CONFIRMATION.exec(name)?.[1];
    if (id === undefined) continue;
    const read = linesOf(file(name));
    const own = confirmations.length + read.length > MAX_ROWS ? [null] : read;
    const checks: PackConfirmationCheck[] = [];
    for (const [line, jws] of (own.length === 0 ? [null] : own).entries())
      checks.push(await confirmationOf(id, line, jws, jwks, expected, contents));
    confirmations.push(...checks);
    const verdicts = checks.map((c) => c.verdict);
    confirmationLeaves.set(id, leavesOf(own, verdicts));
  }
  const all: Leaves = {
    kind: expected.kind,
    receipt: leavesOf(lines, signatures),
    confirmations: confirmationLeaves,
    rechecks: names.some((name) => RECHECK.test(name)),
  };
  const anchors: PackAnchorCheck[] = [];
  const tries = { left: MAX_TRIES };
  for (const name of names) {
    const period = ANCHORS.exec(name)?.[1];
    if (period === undefined) continue;
    const read =
      anchors.length < MAX_ROWS ? entriesOf(bytes(name) ?? new Uint8Array()) : "too_many";
    const entries =
      typeof read !== "string" && anchors.length + read.length > MAX_ROWS ? "too_many" : read;
    if (entries !== "too_many") checked.add(name);
    if (typeof entries === "string") {
      const none = { signature_index: null, confirmation_id: null };
      anchors.push({ period, index: 0, result: entries, ...none });
      continue;
    }
    const rootName = `anchors/${period}.root`;
    const root = bytes(rootName);
    for (const [index, entry] of entries.entries()) {
      const check = await anchorOf(entry, period, all, root, tries);
      if (USES_ROOT.includes(check.result)) checked.add(rootName);
      anchors.push({ period, index, ...check });
    }
  }
  const not_checked = (verdict.files ?? []).filter((path) => !checked.has(path));
  return { pack: verdict, signatures, anchors, confirmations, not_checked };
};
