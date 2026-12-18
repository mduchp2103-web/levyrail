// A receipt's anchors, per signature (ADR-023 §4.2 `verifyReceiptAnchors`, §4.3): for each entry of
// `signatures[]`, its anchor entry, the off-line proof, and the on-line check of each chain the
// caller gives an RPC and trusted addresses for. It also gives each signature's "existed by" time and
// the one result anchoring adds, `key_revoked_anchored_before`. An anchor never turns an invalid
// signature into a valid one, and `chains[]` from the receipt alone never counts.
import { type SignatureResult, type VerifyOptions, verifyReceipt } from "../receipt/verify.js";
import {
  type AnchorChainResult,
  checkAnchorChainOptions,
  checkAnchorOnChain,
  rfc3339Ms,
} from "./onchain.js";
import { type AnchorProofVerdict, verifyAnchorProof } from "./proof.js";

/** One anchor address the reader trusts, with its window (as Levyrail publishes them, §5.4). */
export interface TrustedAnchorAddress {
  readonly address: string;
  readonly from: string;
  readonly until?: string | null;
}

/** How to read one chain: the reader's own RPC and the addresses the reader trusts on it. */
export interface AnchorChainTrust {
  readonly rpcUrl: string;
  readonly addresses: readonly TrustedAnchorAddress[];
}

export interface ReceiptAnchorsOptions extends VerifyOptions {
  /** By CAIP-2 id. A chain left out is not read: its entries are `not_checked`. */
  readonly chains?: Readonly<Record<string, AnchorChainTrust | undefined>>;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface AnchorChainCheck {
  readonly chain: string;
  /** What the receipt says of this chain: a label, never a proof. */
  readonly status: string;
  /** The reader's own check; `not_checked` without an RPC for the chain or an included proof. */
  readonly result: AnchorChainResult | "not_checked";
  readonly block_time?: string;
  readonly block?: string;
}

export type AnchoredSignatureResult = SignatureResult | "key_revoked_anchored_before";

export interface SignatureAnchors {
  /** The entry's place in `signatures[]`. */
  readonly index: number;
  /**
   * The signature's own result (`verifyReceipt`), raised from `key_revoked` to
   * `key_revoked_anchored_before` when an anchored block over equal payload bytes is strictly
   * before the key's `untrusted_from` in the JWKS and came from a signature whose key was trusted
   * at that block (ADR-023 §4.2 edges). Do not re-derive the raise from `existed_by`. The entry's labels and action are checked by
   * `verifyReceiptSignatures` (ADR-018 §6 step 2), not here.
   */
  readonly signature: AnchoredSignatureResult;
  /** The proof of the signature's anchor entry; `null` when the receipt has none for it. */
  readonly proof: AnchorProofVerdict | null;
  /** One check per chain of the entry, in its order; empty without an included proof. */
  readonly chains: readonly AnchorChainCheck[];
  /**
   * The earliest block time at which this signature's payload bytes were anchored, read on chain
   * by the reader, over every signature of the receipt with the same payload bytes whose own
   * signature checked out (`valid`, `valid_key_retired`, `key_revoked`; a re-signed receipt
   * shares it, ADR-018a §2.7); `null` when none was. Beside an un-raised `key_revoked` it shows
   * only that the bytes existed then, not that Levyrail made them: it may come from an anchor
   * under a key already untrusted, so never compare it with `untrusted_from`.
   */
  readonly existed_by: string | null;
  /** The chain of `existed_by`. */
  readonly existed_by_chain: string | null;
}

export interface ReceiptAnchorsVerdict {
  readonly signatures: readonly SignatureAnchors[];
}

/**
 * The verdicts this library made, with the receipt and JWKS each was made for and a snapshot of
 * what decides a raise: the receipt's `signatures` and `anchors`, the JWKS and the issuer.
 */
const issued = new WeakMap<
  ReceiptAnchorsVerdict,
  { receipt: unknown; jwks: unknown; snapshot: string | null; raised: boolean[] }
>();

/**
 * A private copy of what a check reads, taken once at entry: the receipt's `signatures` and
 * `anchors`, and the JWKS. Every later step reads only this copy, so the caller's objects changing
 * while a check awaits cannot reach it (Codex CX15-1664). A part that cannot be copied (a
 * function, a proxy) is read as absent, and `complete` is false: then nothing is raised.
 */
export interface FrozenInputs {
  readonly signatures: unknown;
  readonly anchors: unknown;
  readonly jwks: unknown;
  readonly complete: boolean;
}
export const frozenInputs = (receipt: unknown, jwks: unknown): FrozenInputs => {
  let complete = true;
  const copy = (read: () => unknown): unknown => {
    try {
      return structuredClone(read());
    } catch {
      complete = false;
      return undefined;
    }
  };
  const r = copy(() => {
    const o = obj(receipt);
    return { signatures: own(o, "signatures"), anchors: own(o, "anchors") };
  }) as { signatures?: unknown; anchors?: unknown } | undefined;
  const keys = copy(() => jwks);
  return { signatures: r?.signatures, anchors: r?.anchors, jwks: keys, complete };
};

/**
 * Canonical JSON (keys sorted) of the inputs a raise rests on; `null` when they cannot be written
 * (a cycle, a BigInt, too deep), and then nothing is raised.
 */
const snapshotOf = (inputs: FrozenInputs, issuer: string | null): string | null => {
  if (!inputs.complete) return null;
  const canon = (x: unknown, depth: number): unknown => {
    if (depth > 64) throw new RangeError("too deep");
    if (Array.isArray(x)) return x.map((y) => canon(y, depth + 1));
    if (typeof x === "object" && x !== null) {
      const o = x as Loose;
      return Object.fromEntries(
        Object.keys(o)
          .sort()
          .map((k) => [k, canon(o[k], depth + 1)]),
      );
    }
    return x;
  };
  try {
    return JSON.stringify(canon([inputs.signatures, inputs.anchors, inputs.jwks, issuer], 0));
  } catch {
    return null;
  }
};

/**
 * For `verifyReceiptSignatures`: which entries of `signatures[]` are `key_revoked_anchored_before`.
 * The verdict must be one `verifyReceiptAnchors` made for this same receipt and JWKS object; any
 * other value is the caller's error. If the receipt's signatures or anchors, the JWKS or the issuer
 * changed since, the evidence is stale and nothing is raised (Codex CX15-1664).
 */
export const anchoredBeforeOf = (
  anchors: unknown,
  receipt: unknown,
  jwks: unknown,
  expectedIssuer: string | null = null,
  inputs: FrozenInputs = frozenInputs(receipt, jwks),
): readonly boolean[] => {
  const made = issued.get(anchors as ReceiptAnchorsVerdict);
  if (made === undefined || made.receipt !== receipt || made.jwks !== jwks)
    throw new TypeError(
      "anchors is the result of verifyReceiptAnchors for this same receipt and jwks",
    );
  // `inputs` is the copy the verdict reads: the raise holds only if it is what the check read
  const now = snapshotOf(inputs, expectedIssuer);
  return now !== null && now === made.snapshot ? made.raised : [];
};

/** The results whose signature checked out: only their anchors say when Levyrail's bytes existed. */
const SIGNED: ReadonlySet<SignatureResult> = new Set(["valid", "valid_key_retired", "key_revoked"]);

type Loose = Record<string, unknown>;
const obj = (x: unknown): Loose | null =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Loose) : null;
const own = (o: Loose | null, k: string): unknown =>
  o !== null && Object.hasOwn(o, k) ? o[k] : undefined;

/** The `untrusted_from` of the one key with this `kid`, as milliseconds; `null` when not usable. */
const untrustedFrom = (jwks: unknown, kid: string | null): number | null => {
  const keys = own(obj(jwks), "keys");
  if (kid === null || !Array.isArray(keys)) return null;
  const matches = keys.filter((k) => own(obj(k), "kid") === kid);
  if (matches.length !== 1) return null;
  const key = obj(matches[0]);
  const from = rfc3339Ms(own(key, "untrusted_from"));
  // never later than revoked_at (ADR-018a), which must be there: a key that says otherwise, or
  // is revoked without one, is out of form and not raised
  const at = rfc3339Ms(own(key, "revoked_at"));
  return from !== null && at !== null && from <= at ? from : null;
};

/** The options' chains, checked before any read: an entry out of form is the caller's error. */
const trustOf = (options: ReceiptAnchorsOptions | null | undefined) => {
  const chains = options?.chains ?? {};
  if (obj(chains) === null) throw new TypeError("chains is an object keyed by CAIP-2 id");
  for (const [chain, t] of Object.entries(chains)) {
    if (t === undefined) continue;
    if (!Array.isArray(t.addresses) || t.addresses.length === 0)
      throw new TypeError("each chain has at least one trusted address");
    // every entry is checked here, before any read, even when the receipt has no anchors
    for (const a of t.addresses as readonly TrustedAnchorAddress[])
      checkAnchorChainOptions(chain, {
        rpcUrl: t.rpcUrl,
        expectedAnchorAddress: a.address,
        from: a.from,
        until: a.until ?? null,
        ...(options?.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      });
  }
  return (chain: string): AnchorChainTrust | undefined =>
    Object.hasOwn(chains, chain) ? chains[chain] : undefined;
};

/** One chain entry against every trusted address of its chain: the first that is not
 * `wrong_sender` stands, since a record has one sender. */
type ChainRead = Omit<AnchorChainCheck, "chain" | "status">;

const checkChain = async (
  anchor: unknown,
  entry: Loose,
  trust: AnchorChainTrust,
  options: ReceiptAnchorsOptions | null | undefined,
  cache: Map<string, Promise<ChainRead>>,
): Promise<ChainRead> => {
  let last: ChainRead = { result: "wrong_sender" };
  const a0 = obj(anchor);
  for (const a of trust.addresses) {
    // one read per record and trusted address (with its window): entries naming the same record share it
    const key = JSON.stringify([
      entry["chain"],
      entry["tx"],
      own(a0, "period"),
      own(a0, "tree_size"),
      own(a0, "root"),
      a.address,
      a.from,
      a.until ?? null,
    ]);
    let pending = cache.get(key);
    if (pending === undefined) {
      pending = checkAnchorOnChain(anchor, entry, {
        rpcUrl: trust.rpcUrl,
        expectedAnchorAddress: a.address,
        from: a.from,
        until: a.until ?? null,
        ...(options?.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      });
      cache.set(key, pending);
    }
    const v = await pending;
    last = v;
    if (v.result !== "wrong_sender") break;
  }
  return last;
};

/**
 * Checks a receipt's anchors per signature (ADR-023 §4.2): for each entry of `signatures[]`, finds
 * its anchor entry by its `receipt_version` and `kid` labels, runs `verifyAnchorProof`, and, for an
 * included proof, `checkAnchorOnChain` on each chain of the entry that `options.chains` names,
 * with the reader's own RPC and trusted addresses. A receipt out of form gives results, never an
 * exception; options out of form throw. Pass the result to `verifyReceiptSignatures` as
 * `options.anchors` for the verdict of ADR-018 §6 with `key_revoked_anchored_before`.
 */
export const verifyReceiptAnchors = async (
  receipt: unknown,
  jwks: unknown,
  options?: ReceiptAnchorsOptions | null,
): Promise<ReceiptAnchorsVerdict> => {
  const trust = trustOf(options);
  const issuer = options?.expectedIssuer ?? null;
  // one private copy at entry; every step below reads it, never the caller's objects
  const inputs = frozenInputs(receipt, jwks);
  const snapshot = snapshotOf(inputs, issuer);
  const keys = inputs.jwks;
  const rawSignatures = inputs.signatures;
  const rawAnchors = inputs.anchors;
  const signatures = Array.isArray(rawSignatures) ? rawSignatures.slice(0, 1000) : [];
  const anchors = Array.isArray(rawAnchors) ? rawAnchors.slice(0, 1000) : [];
  const verifyOptions =
    options?.expectedIssuer === undefined ? null : { expectedIssuer: options.expectedIssuer };

  const cache = new Map<string, Promise<ChainRead>>();
  const rows: {
    signature: SignatureResult;
    kid: string | null;
    bytes: string | null;
    proof: AnchorProofVerdict | null;
    chains: AnchorChainCheck[];
  }[] = [];
  for (const raw of signatures) {
    const e = obj(raw);
    const jws = own(e, "jws");
    const v = await verifyReceipt(typeof jws === "string" ? jws : "", keys, verifyOptions);
    const version = own(e, "receipt_version");
    const kid = own(e, "kid");
    const mine = anchors.filter(
      (a) => own(obj(a), "receipt_version") === version && own(obj(a), "kid") === kid,
    );
    let proof: AnchorProofVerdict | null = null;
    if (mine.length > 1) proof = { result: "malformed" };
    else if (mine.length === 1) proof = await verifyAnchorProof(jws, mine[0]);
    const chains: AnchorChainCheck[] = [];
    // only a signature that checked out has anchors worth reading: no other can lend or be raised
    if (proof?.result === "included" && SIGNED.has(v.result))
      for (const c of own(obj(mine[0]), "chains") as Loose[]) {
        const chain = c["chain"] as string;
        const status = c["status"] as string;
        const t = trust(chain);
        chains.push({
          chain,
          status,
          ...(t === undefined
            ? { result: "not_checked" as const }
            : await checkChain(mine[0], c, t, options, cache)),
        });
      }
    // the payload bytes, as the JWS's payload part: base64url is canonical in a verified JWS
    const bytes = typeof jws === "string" && v.kid !== null ? (jws.split(".")[1] ?? null) : null;
    rows.push({ signature: v.result, kid: v.kid, bytes, proof, chains });
  }

  /**
   * Whether `c`, an anchor of `other`'s entry, can raise a revoked key's signature over the same
   * bytes: `other`'s key was trusted at that block. A revoked key lends only an anchor from before
   * its own `untrusted_from`; from then on its holder may have made the bytes (review B1).
   */
  const lends = (other: (typeof rows)[number], c: AnchorChainCheck): boolean => {
    if (other.signature !== "key_revoked") return true;
    const own = untrustedFrom(keys, other.kid);
    const at = c.block_time === undefined ? null : rfc3339Ms(c.block_time);
    return own !== null && at !== null && at < own;
  };
  const out: SignatureAnchors[] = [];
  const raised: boolean[] = [];
  rows.forEach((row, index) => {
    // "existed by": the earliest anchored block over the signatures with the same payload bytes
    // that checked out; `trusted` is the earliest of those whose own key was trusted then
    let existed: AnchorChainCheck | null = null;
    let trusted: AnchorChainCheck | null = null;
    const earlier = (c: AnchorChainCheck, than: AnchorChainCheck | null) =>
      c.block_time !== undefined &&
      (than?.block_time === undefined || c.block_time < than.block_time);
    for (const other of rows)
      if (row.bytes !== null && other.bytes === row.bytes && SIGNED.has(other.signature))
        for (const c of other.chains)
          if (c.result === "anchored") {
            if (earlier(c, existed)) existed = c;
            if (lends(other, c) && earlier(c, trusted)) trusted = c;
          }
    const from = row.signature === "key_revoked" ? untrustedFrom(keys, row.kid) : null;
    const before =
      snapshot !== null &&
      trusted?.block_time !== undefined &&
      from !== null &&
      (rfc3339Ms(trusted.block_time) ?? Number.POSITIVE_INFINITY) < from;
    raised.push(before);
    out.push({
      index,
      signature: before ? "key_revoked_anchored_before" : row.signature,
      proof: row.proof,
      chains: row.chains,
      existed_by: existed?.block_time ?? null,
      existed_by_chain: existed?.chain ?? null,
    });
  });
  const verdict: ReceiptAnchorsVerdict = { signatures: out };
  issued.set(verdict, { receipt, jwks, snapshot, raised });
  return verdict;
};
