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

// This library's bounds over one pack: a few kilobytes of ZIP can inflate to millions of lines or
// objects, each of which would cost work and a result. What is past a bound is never called checked.
/** The bytes of all JWS files read, and of all anchor files read. */
const MAX_BYTES = 4 * 1024 * 1024;
/** The lines of all JWS files, the entries of all anchor files, and the proofs tried. */
const MAX_WORK = 2000;
/** The `{` and `[` bytes in one anchor file: 1000 entries, each with its path and four chains, fit. */
const MAX_FILE_NODES = 10_000;
/** The cap of a receipt's `anchors[]`: a file with more is `too_many` (ADR-034 §4.2). */
const MAX_FILE_ENTRIES = 1000;
/** The results that say something of the period's root file. */
const USES_ROOT: readonly PackAnchorResult[] = ["included", "signature_not_valid", "root_mismatch"];
/** The results of an entry that nothing here checked. */
const UNCHECKED: readonly PackAnchorResult[] = ["not_checked", "too_many"];
const ANCHORS = /^anchors\/(.+)\.json$/;
const CONFIRMATION = /^confirmations\/(.+)\.jws$/;
const RECHECK = /^rechecks\/[^/]+\/receipt\.jws$/;

/**
 * One anchor entry's result. `included`: the JWS on line `signature_index` is a leaf of the tree
 * whose root is the pack's root file, which dates nothing by itself, and its signature holds.
 * `signature_not_valid`: the same leaf, but its signature does not hold; its line's own result says
 * why, a revoked key included. `malformed`: not an entry, or one that names no JWS in the pack.
 * `not_checked`: it may belong to a JWS that was not read here: a verification's entry beside
 * re-check receipts, or a JWS file over a bound or not ASCII. `too_many`: over a bound. Only
 * `included` counts.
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
  /** One result per line of `receipt.jws`; empty, which is no pass, when the pack has none. A file over
   * a bound is one `malformed` line, and is in `not_checked`. */
  readonly signatures: readonly (SignatureVerdict | VerificationVerdict)[] | null;
  readonly anchors: readonly PackAnchorCheck[] | null;
  readonly confirmations: readonly PackConfirmationCheck[] | null;
  /**
   * The files that match the list but whose content was not checked here, or not all of it: `receipt.json` against
   * the signatures (`verifyReceiptSignatures` does that), `jwks.json`, timestamp tokens, evidence,
   * re-checks, the summary, what is over a bound, and a JWS file that is not ASCII.
   */
  readonly not_checked: readonly string[] | null;
}

interface Budget {
  bytes: number;
  work: number;
}
const budget = (): Budget => ({ bytes: MAX_BYTES, work: MAX_WORK });

/** A JWS file's lines, `null` for a blank one; `unread` for a file over a bound or not ASCII. */
const linesOf = (raw: Uint8Array, left: Budget): readonly (string | null)[] | "unread" => {
  if (raw.length === 0) return [];
  let count = raw.at(-1) === 0x0a ? 0 : 1;
  for (const b of raw) if (b === 0x0a) count++;
  if (count > left.work) return "unread";
  left.work -= count;
  if (raw.some((b) => b > 0x7f)) return "unread";
  const lines = new TextDecoder().decode(raw).split("\n");
  return lines.slice(0, count).map((line) => (line === "" ? null : line));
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

const hexOf = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** The version and payload hash, as a confirmation names them (ADR-034 §3.3). */
const contentOf = async (payload: object): Promise<string> => {
  const bytes = canonicalBytes(payload) as Uint8Array<ArrayBuffer>;
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  const version = "receipt_version" in payload ? String(payload.receipt_version) : "1";
  return `${version}:${hexOf(hash)}`;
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

/** The entries of an anchor file, or the one result of the whole file. One with a repeated key, which
 * JSON.parse would merge, is refused: outside strings, the text has one colon for each member. */
const entriesOf = (raw: Uint8Array, left: Budget): unknown[] | "malformed" | "too_many" => {
  let nodes = 0;
  for (const b of raw) if (b === 0x5b || b === 0x7b) nodes++;
  if (nodes > MAX_FILE_NODES) return "too_many";
  let text: string;
  let value: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
    value = JSON.parse(text);
  } catch {
    return "malformed";
  }
  if (!Array.isArray(value)) return "malformed";
  if (value.length > MAX_FILE_ENTRIES || value.length > left.work) return "too_many";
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
  if (colons !== members) return "malformed";
  left.work -= value.length;
  return value as unknown[];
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
  kind: AnchorKind,
): Leaf[] =>
  lines.flatMap((jws, index): Leaf[] => {
    if (jws === null || lines.indexOf(jws) !== index) return [];
    const labels = jwsLabels(jws, kind);
    // only `valid` and `valid_key_retired` carry a payload
    return labels === null
      ? []
      : [{ jws, index, labels, holds: verdicts[index]?.payload !== undefined }];
  });

/** The leaves of one JWS file; `null` when it was not read: over a bound, or not ASCII. */
type FileLeaves = readonly Leaf[] | null;
/** The pack's JWS, by where they are. */
interface Leaves {
  readonly kind: Expected["kind"];
  readonly receipt: FileLeaves;
  readonly confirmations: ReadonlyMap<string, FileLeaves>;
  readonly rechecks: boolean;
}
interface Pool {
  readonly leaves: readonly Leaf[];
  /** The entry may belong to a JWS of the pack that was not read. */
  readonly unread: boolean;
  /** For a confirmation in the pack: its id. */
  readonly confirmation_id: string | null;
}
/** The JWS of the entry's kind; none, for a kind not in the pack. */
const poolOf = (kind: AnchorKind, entry: unknown, all: Leaves): Pool => {
  if (kind === "confirmation") {
    const { confirmation_id: id } = entry as { confirmation_id: string };
    const own = all.confirmations.get(id);
    if (own === undefined) return { leaves: [], unread: false, confirmation_id: null };
    return { leaves: own ?? [], unread: own === null, confirmation_id: id };
  }
  const own = (kind === "receipt") === (all.kind === "action") ? all.receipt : [];
  const unread = own === null || (kind === "verification" && all.rechecks);
  return { leaves: own ?? [], unread, confirmation_id: null };
};

const anchorOf = async (
  entry: unknown,
  period: string,
  all: Leaves,
  root: string | undefined,
  tries: Budget,
): Promise<Omit<PackAnchorCheck, "period" | "index">> => {
  const kind = kindOfSchema((entry as { schema?: unknown } | null)?.schema);
  const a = kind === null ? null : parseEntryOf(entry, kind);
  if (kind === null || a === null)
    return { result: "malformed", signature_index: null, confirmation_id: null };
  const { leaves, unread, confirmation_id } = poolOf(kind, entry, all);
  const not = (result: PackAnchorResult) => ({ result, signature_index: null, confirmation_id });
  const named = leaves.filter((l) => namesLabels(a, l.labels));
  if (named.length > tries.work) return not("too_many");
  tries.work -= named.length;
  let result: PackAnchorResult = "malformed";
  for (const { jws, index, holds } of named) {
    const proof = await verifyAnchorProof(jws, entry, { kind });
    if (proof.result === "not_included") result = "not_included";
    if (proof.result !== "included") continue;
    if (proof.period !== period) return not("period_mismatch");
    if (root === undefined) return not("no_root");
    if (root !== proof.root) return not("root_mismatch");
    // a caller checks both (ADR-023 §4.2): an anchor never makes up for a signature that fails
    const included = holds ? "included" : "signature_not_valid";
    return { result: included, signature_index: index, confirmation_id };
  }
  // none of the JWS read here is its leaf, but one that was not read may be
  return not(unread ? "not_checked" : result);
};

/**
 * Runs `verifyEvidencePack` and, only when the pack's list holds (`valid`, `valid_key_retired` or
 * `unsigned`), checks each proof in it: every line of `receipt.jws` (a signature of another receipt
 * is `malformed`), every line of each confirmation, and every anchor entry, by its own schema and
 * against the pack's JWS it names, from the leaf to the bytes of `anchors/<period>.root` (ADR-023
 * §4.2). An anchor never turns an invalid signature into a valid one, and reading the chain or the
 * timestamp is the caller's next step. `jwks` is read while it runs, as in `verifyEvidencePack`: do
 * not change it before the promise settles.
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
  /**
   * A file's bytes, `undefined` when it is not in the pack, `too_many` when it is over what is left.
   * `checkPack` has read each one whole, so none is broken.
   */
  const bytes = (name: string, left: Budget): Uint8Array | "too_many" | undefined => {
    const body = zip.read(name, left.bytes);
    if (body === undefined) return undefined;
    if (typeof body === "string") return "too_many";
    left.bytes -= body.length;
    return body;
  };
  const jwsLeft = budget();
  const jwsLines = (name: string): readonly (string | null)[] | "unread" => {
    const raw = bytes(name, jwsLeft) ?? new Uint8Array();
    const read = raw === "too_many" ? "unread" : linesOf(raw, jwsLeft);
    if (read !== "unread") checked.add(name);
    return read;
  };

  const own = jwsLines("receipt.jws");
  const lines = own === "unread" ? [null] : own;
  const signatures: (SignatureVerdict | VerificationVerdict)[] = [];
  for (const line of lines) signatures.push(await signatureOf(line, jwks, expected));
  const contents = new Set<string>();
  for (const { payload } of signatures)
    if (payload !== undefined) contents.add(await contentOf(payload));

  const names = [...zip.names].sort();
  const confirmations: PackConfirmationCheck[] = [];
  const confirmationLeaves = new Map<string, FileLeaves>();
  for (const name of names) {
    const id = CONFIRMATION.exec(name)?.[1];
    if (id === undefined) continue;
    const read = jwsLines(name);
    const checks: PackConfirmationCheck[] = [];
    // an empty file, or one not read, is one bad line
    const own = read === "unread" || read.length === 0 ? [null] : read;
    for (const [line, jws] of own.entries())
      checks.push(await confirmationOf(id, line, jws, jwks, expected, contents));
    confirmations.push(...checks);
    const verdicts = checks.map((c) => c.verdict);
    confirmationLeaves.set(id, read === "unread" ? null : leavesOf(read, verdicts, "confirmation"));
  }
  const all: Leaves = {
    kind: expected.kind,
    receipt:
      own === "unread"
        ? null
        : leavesOf(own, signatures, expected.kind === "action" ? "receipt" : "verification"),
    confirmations: confirmationLeaves,
    rechecks: names.some((name) => RECHECK.test(name)),
  };
  const anchors: PackAnchorCheck[] = [];
  const anchorsLeft = budget();
  const tries = budget();
  for (const name of names) {
    const period = ANCHORS.exec(name)?.[1];
    if (period === undefined) continue;
    const raw = bytes(name, anchorsLeft);
    const entries = raw instanceof Uint8Array ? entriesOf(raw, anchorsLeft) : "too_many";
    if (typeof entries === "string") {
      if (entries !== "too_many") checked.add(name);
      const none = { signature_index: null, confirmation_id: null };
      anchors.push({ period, index: 0, result: entries, ...none });
      continue;
    }
    const rootName = `anchors/${period}.root`;
    const rootBytes = zip.read(rootName, 32);
    // "" for a longer file; no entry's root is that, nor the hex of a shorter one
    const root =
      rootBytes instanceof Uint8Array ? hexOf(rootBytes) : rootBytes === undefined ? undefined : "";
    const checks: PackAnchorCheck[] = [];
    for (const [index, entry] of entries.entries())
      checks.push({ period, index, ...(await anchorOf(entry, period, all, root, tries)) });
    if (checks.some((c) => USES_ROOT.includes(c.result))) checked.add(rootName);
    if (!checks.some((c) => UNCHECKED.includes(c.result))) checked.add(name);
    anchors.push(...checks);
  }
  const not_checked = (verdict.files ?? []).filter((path) => !checked.has(path));
  return { pack: verdict, signatures, anchors, confirmations, not_checked };
};
