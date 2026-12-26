// The off-line check of one anchor entry (ADR-023 §4.2 `verifyAnchorProof`): that a JWS of a receipt,
// a verification or a confirmation is a leaf of the tree whose root the entry names. It does not
// check the signature (that is `verifyReceipt` and its siblings) and reads no chain (that is `checkAnchorOnChain`). Each failure gives one result,
// never an exception; only a runtime without Web Crypto SHA-256 throws.
import { leafHash, rootFromInclusionPath } from "./merkle.js";

export type AnchorProofResult = "included" | "not_included" | "label_mismatch" | "malformed";

/** The kinds of JWS an entry can be for (ADR-023 §4.1), each with its own schema and labels. */
export type AnchorKind = "receipt" | "verification" | "confirmation";

export interface AnchorProofVerdict {
  readonly result: AnchorProofResult;
  /** For `included`: what the proof binds the JWS to. `period` is a label, never a time claim. */
  readonly root?: string;
  readonly period?: string;
  readonly tree_size?: number;
}

/** The networks an anchor may name (ADR-023 §5.1), by CAIP-2 id. */
export const ANCHOR_CHAINS: readonly string[] = [
  "eip155:8453",
  "eip155:84532",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
];

/**
 * The test networks of `ANCHOR_CHAINS`. A deployment anchors on test networks only or mainnets
 * only, so an entry naming both is `malformed`, as the contract, the database and the receipt page
 * refuse it.
 */
export const ANCHOR_TEST_CHAINS: readonly string[] = [
  "eip155:84532",
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
];

const HEX32 = /^[0-9a-f]{64}$/;
const KID = /^lr-[0-9]{4}(0[1-9]|1[0-2])-[0-9a-f]{8}$/;
const PERIOD = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;
const BLOCK = /^(0|[1-9][0-9]{0,19})$/;
const EVM_TX = /^0x[0-9a-f]{64}$/;
const SOLANA_TX = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MIN_TREE = 16;
const MAX_TREE = 2 ** 20;

type Loose = Record<string, unknown>;
const obj = (x: unknown): Loose | null =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Loose) : null;
const exactKeys = (o: Loose, keys: readonly string[]): boolean => {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(o, k));
};
const hex = (s: string): Uint8Array =>
  Uint8Array.from({ length: s.length / 2 }, (_, i) => parseInt(s.slice(2 * i, 2 * i + 2), 16));

interface Form {
  readonly schema: string;
  /** The JWS header's `typ`: the leaf is the same for every kind, so this tells them apart. */
  readonly typ: string;
  /** The longest compact JWS of this kind: a 16 KiB payload under its own header. */
  readonly maxJws: number;
  readonly labels: readonly string[];
}
const FORMS: ReadonlyMap<unknown, Form> = new Map<AnchorKind, Form>([
  [
    "receipt",
    {
      schema: "levyrail.receipt_anchor.v1",
      typ: "levyrail-receipt+jws",
      maxJws: 22029,
      labels: ["receipt_version", "kid"],
    },
  ],
  [
    "verification",
    {
      schema: "levyrail.verification_anchor.v1",
      typ: "levyrail-verification+jws",
      maxJws: 22036,
      labels: ["kid"],
    },
  ],
  [
    "confirmation",
    {
      schema: "levyrail.confirmation_anchor.v1",
      typ: "levyrail-confirmation+jws",
      maxJws: 22036,
      labels: ["confirmation_id", "kid"],
    },
  ],
]);
const BODY_KEYS = ["period", "tree_size", "leaf_index", "salt", "path", "root", "chains"] as const;
const CHAIN_KEYS = ["chain", "tx", "status", "block", "block_time"] as const;
const TIMESTAMP_KEYS = ["status", "gen_time", "tsa", "token_sha256"] as const;
/** The authority's name: printable ASCII, 1 to 256 characters (ADR-035 §3.4). */
const TSA = /^[\x20-\x7e]{1,256}$/;

/** A date that exists, year 0001 or later, written as `toISOString` writes it. */
export const isDate = (p: string): boolean => isTime(`${p}T00:00:00.000Z`);
const isTime = (t: string): boolean => {
  const d = new Date(t);
  return !Number.isNaN(d.getTime()) && d.getUTCFullYear() >= 1 && d.toISOString() === t;
};

/** One chain's record, in the shape of `levyrail.receipt_anchor.v1` (ADR-023 §4.1). */
export const isChainEntry = (x: unknown): boolean => {
  const c = obj(x);
  if (c === null || !exactKeys(c, CHAIN_KEYS)) return false;
  const chain = c["chain"];
  if (typeof chain !== "string" || !ANCHOR_CHAINS.includes(chain)) return false;
  const status = c["status"];
  if (status !== "pending" && status !== "anchored" && status !== "unknown") return false;
  const [tx, block, time] = [c["tx"], c["block"], c["block_time"]];
  if (status !== "anchored") return tx === null && block === null && time === null;
  const txForm = chain.startsWith("eip155:") ? EVM_TX : SOLANA_TX;
  return (
    typeof tx === "string" &&
    txForm.test(tx) &&
    typeof block === "string" &&
    BLOCK.test(block) &&
    typeof time === "string" &&
    TIME.test(time) &&
    isTime(time)
  );
};

/**
 * The day's timestamp as an entry states it (ADR-035 §3.4). Only its form is checked: it is outside
 * every signature, so it proves nothing here and changes no result.
 */
const isTimestamp = (x: unknown): boolean => {
  const t = obj(x);
  if (t === null || !exactKeys(t, TIMESTAMP_KEYS)) return false;
  const [status, time, tsa, token] = [t["status"], t["gen_time"], t["tsa"], t["token_sha256"]];
  if (status === "pending" || status === "failed")
    return time === null && tsa === null && token === null;
  return (
    status === "stamped" &&
    typeof time === "string" &&
    TIME.test(time) &&
    isTime(time) &&
    typeof tsa === "string" &&
    TSA.test(tsa) &&
    typeof token === "string" &&
    HEX32.test(token)
  );
};

interface EntryBody {
  readonly kid: string;
  readonly period: string;
  readonly tree_size: number;
  readonly leaf_index: number;
  readonly salt: string;
  readonly path: readonly string[];
  readonly root: string;
}

export interface AnchorEntry extends EntryBody {
  readonly receipt_version: number;
}

/** An entry of any kind; each kind has only its own labels. */
export interface AnyEntry extends EntryBody {
  readonly receipt_version?: number;
  readonly confirmation_id?: string;
}

/** ADR-023 §4.2 step 1: the entry is exactly the schema of `form`, or `null`. */
const parseEntry = (x: unknown, form: Form): AnyEntry | null => {
  const a = obj(x);
  if (a === null) return null;
  // `timestamp` is there only while the authority is on (ADR-035 §3.4)
  const stamp = Object.hasOwn(a, "timestamp") ? ["timestamp"] : [];
  if (!exactKeys(a, ["schema", ...form.labels, ...BODY_KEYS, ...stamp])) return null;
  if (stamp.length > 0 && !isTimestamp(a["timestamp"])) return null;
  if (a["schema"] !== form.schema) return null;
  const [kid, period, size, index] = [a["kid"], a["period"], a["tree_size"], a["leaf_index"]];
  const labels: { receipt_version?: number; confirmation_id?: string } = {};
  if (form.labels.includes("receipt_version")) {
    const version = a["receipt_version"];
    if (!Number.isSafeInteger(version) || (version as number) < 1) return null;
    labels.receipt_version = version as number;
  }
  if (form.labels.includes("confirmation_id")) {
    const id = a["confirmation_id"];
    if (typeof id !== "string" || !UUID.test(id)) return null;
    labels.confirmation_id = id;
  }
  const [salt, path, root, chains] = [a["salt"], a["path"], a["root"], a["chains"]];
  if (typeof kid !== "string" || !KID.test(kid)) return null;
  if (typeof period !== "string" || !PERIOD.test(period) || !isDate(period)) return null;
  if (!Number.isSafeInteger(size) || (size as number) < MIN_TREE || (size as number) > MAX_TREE)
    return null;
  // a power of two (ADR-023 §2.2)
  if (((size as number) & ((size as number) - 1)) !== 0) return null;
  if (!Number.isSafeInteger(index)) return null;
  if (typeof salt !== "string" || !HEX32.test(salt)) return null;
  if (typeof root !== "string" || !HEX32.test(root)) return null;
  if (!Array.isArray(path) || path.length > 20) return null;
  if (!path.every((p) => typeof p === "string" && HEX32.test(p))) return null;
  if (!Array.isArray(chains) || chains.length < 1 || chains.length > ANCHOR_CHAINS.length)
    return null;
  if (!chains.every(isChainEntry)) return null;
  const names = chains.map((c) => (c as Loose)["chain"] as string);
  if (!names.every((n, i) => i === 0 || (names[i - 1] as string) < n)) return null;
  const tests = names.filter((n) => ANCHOR_TEST_CHAINS.includes(n)).length;
  if (tests !== 0 && tests !== names.length) return null;
  return {
    ...labels,
    kid,
    period,
    tree_size: size as number,
    leaf_index: index as number,
    salt,
    path: path as string[],
    root,
  };
};

/** The kind whose schema this is, or `null`. */
export const kindOfSchema = (schema: unknown): AnchorKind | null => {
  for (const [kind, form] of FORMS) if (form.schema === schema) return kind as AnchorKind;
  return null;
};
export const parseEntryOf = (x: unknown, kind: AnchorKind): AnyEntry | null =>
  parseEntry(x, FORMS.get(kind) as Form);

/** ADR-023 §4.2 step 1: the entry is exactly `levyrail.receipt_anchor.v1`, or `null`. */
export const parseAnchorEntry = (x: unknown): AnchorEntry | null =>
  parseEntry(x, FORMS.get("receipt") as Form) as AnchorEntry | null;

/** The JWS's header and payload, read without checking the signature; `null` where there is none. */
const jwsParts = (jws: string): readonly [Loose | null, Loose | null] => {
  const [h, p] = jws.split(".");
  const json = (s: string | undefined): unknown => {
    if (s === undefined || s.length % 4 === 1) return undefined;
    try {
      const bin = atob(
        s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4),
      );
      return JSON.parse(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          Uint8Array.from(bin, (c) => c.charCodeAt(0)),
        ),
      ) as unknown;
    } catch {
      return undefined;
    }
  };
  return [obj(json(h)), obj(json(p))];
};
const own = (o: Loose, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);

/** What an entry's labels are compared with, as the JWS says it: no signature is checked. */
export interface JwsLabels {
  readonly kid: unknown;
  readonly receipt_version: unknown;
  readonly confirmation_id: unknown;
}
const labelsOf = (header: Loose, payload: Loose): JwsLabels => ({
  kid: own(header, "kid"),
  receipt_version: own(payload, "receipt_version"),
  confirmation_id: own(payload, "confirmation_id"),
});
/** The labels of a compact JWS that `verifyAnchorProof` reads for `kind`; `null` for another line. */
export const jwsLabels = (jws: string, kind: AnchorKind): JwsLabels | null => {
  if (jws.length > (FORMS.get(kind) as Form).maxJws || !JWS.test(jws)) return null;
  const [header, payload] = jwsParts(jws);
  return header === null || payload === null ? null : labelsOf(header, payload);
};
/** Whether the entry's labels, those of its kind, are the JWS's (ADR-023 §4.2 step 5). */
export const namesLabels = (a: AnyEntry, l: JwsLabels): boolean =>
  l.kid === a.kid &&
  (a.receipt_version === undefined || l.receipt_version === a.receipt_version) &&
  (a.confirmation_id === undefined || l.confirmation_id === a.confirmation_id);

/**
 * Checks one anchor entry against a JWS (ADR-023 §4.2), off-line, in this order: the entry's schema,
 * which is the one of `kind`, for a JWS of that kind; `0 ≤ leaf_index < tree_size`; the path's RFC 9162 length for that index and
 * size; the root recomputed from the leaf `salt ‖ jws` and the path (`not_included` when it
 * differs); the JWS's labels against the entry's (`label_mismatch`): `kid` and `receipt_version` for
 * a receipt, `kid` alone for a verification, `confirmation_id` and `kid` for a confirmation. `kind`
 * is what the caller holds, `"receipt"` when left out: it is never taken from the entry.
 * The JWS is taken as the API serves it, its ASCII bytes. The signature is not checked here.
 */
export const verifyAnchorProof = async (
  jws: unknown,
  anchor: unknown,
  options: { readonly kind?: AnchorKind } = {},
): Promise<AnchorProofVerdict> => {
  const malformed: AnchorProofVerdict = { result: "malformed" };
  const { kind = "receipt" } = options;
  const form = FORMS.get(kind);
  if (form === undefined) return malformed;
  if (typeof jws !== "string" || jws.length > form.maxJws || !JWS.test(jws)) return malformed;
  const a = parseEntry(anchor, form);
  if (a === null) return malformed;
  const [header, payload] = jwsParts(jws);
  const typ = header === null ? undefined : own(header, "typ");
  // a receipt's own `typ` is left to `verifyReceipt`; a JWS that names another kind is refused here
  const wrongKind =
    kind === "receipt"
      ? [...FORMS.values()].some((f) => f !== form && f.typ === typ)
      : typ !== form.typ;
  if (wrongKind) return malformed;
  if (a.leaf_index < 0 || a.leaf_index >= a.tree_size) return malformed;
  const leafData = new Uint8Array(32 + jws.length);
  leafData.set(hex(a.salt));
  leafData.set(new TextEncoder().encode(jws), 32);
  const root = await rootFromInclusionPath(
    await leafHash(leafData),
    a.leaf_index,
    a.tree_size,
    a.path.map(hex),
  );
  // a path of another length than RFC 9162 gives for this index and size
  if (root === null) return malformed;
  if (Array.from(root, (b) => b.toString(16).padStart(2, "0")).join("") !== a.root)
    return { result: "not_included" };
  if (header === null || payload === null) return malformed;
  if (!namesLabels(a, labelsOf(header, payload))) return { result: "label_mismatch" };
  return { result: "included", root: a.root, period: a.period, tree_size: a.tree_size };
};
