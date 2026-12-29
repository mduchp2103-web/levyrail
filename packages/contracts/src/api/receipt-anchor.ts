import { z } from "zod";
import { OutRfc3339 } from "./common.js";
import { ReceiptIssuer, ReceiptKid } from "./signed-receipt.js";

/**
 * Receipt anchoring (ADR-023; docs/api-spec-v1.md §6.6e): the `anchors[]` that both receipts carry
 * beside `signatures[]`, and the published anchor addresses of
 * `GET /.well-known/levyrail-anchor-addresses.json`. All `planned` until production anchors on
 * mainnet. Nothing here is signed: `path` and `root` are checked by recomputing them from the salt
 * and the JWS, and `chains[]` by reading the chain (ADR-023 §4.2).
 */

/** The networks an anchor may name (ADR-023 §5.1), by CAIP-2 id. */
export const ANCHOR_CHAINS = [
  "eip155:8453",
  "eip155:84532",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
] as const;
export const AnchorChain = z.enum(ANCHOR_CHAINS);
export type AnchorChain = z.infer<typeof AnchorChain>;
/** The test networks among them (Base Sepolia, Solana devnet): a UI names them "(test network)". */
export const ANCHOR_TEST_CHAINS: readonly AnchorChain[] = [
  "eip155:84532",
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
];
/**
 * True when the chains are all test networks or all mainnets. A deployment anchors on one kind
 * only (mainnets in production, test networks elsewhere), so a list of both is always wrong.
 */
const oneKind = (chains: readonly AnchorChain[]): boolean =>
  chains.every((c) => ANCHOR_TEST_CHAINS.includes(c)) ||
  !chains.some((c) => ANCHOR_TEST_CHAINS.includes(c));
const isEvm = (chain: string): boolean => chain.startsWith("eip155:");

/** 32 bytes in lower-case hex. */
const Hex32 = z.string().regex(/^[0-9a-f]{64}$/);
/** A Base transaction hash. */
const EvmTx = /^0x[0-9a-f]{64}$/;
/** A Solana transaction signature: 64 bytes in base58. */
const SolanaTx = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
/** A decimal string of a Base block number or a Solana slot. */
const BlockNumber = z.string().regex(/^(0|[1-9][0-9]{0,19})$/);

/** The largest batch: 2^20 leaves (ADR-023 §2.3), so `tree_size` is at most 2^20. */
export const MAX_ANCHOR_TREE_SIZE = 2 ** 20;
/** The smallest tree: real leaves are padded with dummy leaves to at least 16 (ADR-023 §2.2). */
export const MIN_ANCHOR_TREE_SIZE = 16;

/** RFC 3339 UTC with exactly three fractional digits and `Z`, as every receipt time (ADR-018 §2). */
const ReceiptTime = z.iso.datetime({ precision: 3 });

/**
 * One chain's record of a batch (ADR-023 §4.1). `tx`, `block` and `block_time` are set exactly when
 * `status` is `anchored`, which means final and confirmed by two independent sources (§5.2), so a
 * reader is never shown a transaction that may never land.
 */
export const AnchorChainEntry = z
  .object({
    chain: AnchorChain,
    tx: z.string().nullable(),
    status: z.enum(["pending", "anchored", "unknown"]),
    block: BlockNumber.nullable(),
    /**
     * The block's time (Base: its `timestamp`; Solana: `getBlockTime` at `finalized`), in the one
     * spelling of a receipt time (ADR-018 §2): UTC, exactly three fractional digits and `Z`.
     */
    block_time: ReceiptTime.nullable(),
  })
  .strict()
  .superRefine((c, ctx) => {
    const fail = (path: string, message: string) => {
      ctx.addIssue({ code: "custom", message, path: [path] });
    };
    const anchored = c.status === "anchored";
    for (const f of ["tx", "block", "block_time"] as const)
      if ((c[f] !== null) !== anchored) fail(f, `${f} is set exactly when the chain is anchored`);
    if (c.tx !== null && !(isEvm(c.chain) ? EvmTx : SolanaTx).test(c.tx))
      fail("tx", isEvm(c.chain) ? "a Base transaction hash" : "a Solana transaction signature");
  });
export type AnchorChainEntry = z.infer<typeof AnchorChainEntry>;

/**
 * The day's RFC 3161 timestamp (ADR-035 §3.4), on each `anchors[]` entry and on each public day
 * (§6.1). Like the rest of `anchors[]` it is outside the receipt's signature: Levyrail's statement
 * of what its worker checked, never a signed claim. `gen_time`, `tsa` and `token_sha256` are set
 * exactly when `status` is `stamped`; `pending` covers attempts in progress and ones held for
 * review, `failed` five attempts without a stored token. Absent while the authority is off.
 */
export const AnchorTimestamp = z
  .object({
    status: z.enum(["pending", "stamped", "failed"]),
    /** `TSTInfo.genTime`, in the one spelling of a receipt time (ADR-018 §2). */
    gen_time: ReceiptTime.nullable(),
    /**
     * The signer certificate's subject as an RFC 4514 string, every character outside printable
     * ASCII already escaped by the worker (`\XX`), at most 256 characters. A page escapes it again.
     */
    tsa: z
      .string()
      .regex(/^[\x20-\x7e]{1,256}$/)
      .nullable(),
    /** SHA-256 of the stored token's DER, to match the `.tst` file of §6.1 or of a pack. */
    token_sha256: Hex32.nullable(),
  })
  .strict()
  .superRefine((t, ctx) => {
    const stamped = t.status === "stamped";
    for (const f of ["gen_time", "tsa", "token_sha256"] as const)
      if ((t[f] !== null) !== stamped)
        ctx.addIssue({
          code: "custom",
          message: `${f} is set exactly when the day is stamped`,
          path: [f],
        });
  });
export type AnchorTimestamp = z.infer<typeof AnchorTimestamp>;

/** `YYYY-MM-DD`, the batch's UTC date label. */
const Period = z.string().regex(/^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/);
/** A `YYYY-MM-DD` that names a date that exists. */
const realDate = (period: string): boolean => {
  const d = new Date(`${period}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === period;
};
const sortedChains = (chains: readonly { chain: string }[]): boolean =>
  chains.every((c, i) => i === 0 || (chains[i - 1]?.chain ?? "") < c.chain);

/** The length of an RFC 9162 inclusion path in a tree whose size is a power of two. */
const pathLength = (treeSize: number): number => Math.log2(treeSize);

/** The keys every anchor entry schema shares after its labels (ADR-023 §4.1). */
const entryShape = {
  period: Period,
  tree_size: z.number().int().min(MIN_ANCHOR_TREE_SIZE).max(MAX_ANCHOR_TREE_SIZE),
  leaf_index: z
    .number()
    .int()
    .min(0)
    .max(MAX_ANCHOR_TREE_SIZE - 1),
  /** The leaf's secret 32-byte salt (§2.1), served only in its own receipt's or confirmation's entry. */
  salt: Hex32,
  path: z.array(Hex32).max(20),
  root: Hex32,
  /** Sorted by `chain`, byte by byte; one entry per chain. */
  chains: z.array(AnchorChainEntry).min(1).max(ANCHOR_CHAINS.length),
  /** The day's timestamp (ADR-035 §3.4); absent while the authority is off. */
  timestamp: AnchorTimestamp.optional(),
};

type AnchorEntryFields = z.infer<z.ZodObject<typeof entryShape>>;

/** The checks every anchor entry schema shares (ADR-023 §2.2, §4.1). */
const checkEntry = (a: AnchorEntryFields, ctx: z.RefinementCtx): void => {
  const fail = (path: string, message: string) => {
    ctx.addIssue({ code: "custom", message, path: [path] });
  };
  if ((a.tree_size & (a.tree_size - 1)) !== 0)
    fail("tree_size", "tree_size is a power of two (ADR-023 §2.2)");
  else if (a.path.length !== pathLength(a.tree_size))
    fail("path", "the path has the RFC 9162 length for this tree size");
  if (a.leaf_index >= a.tree_size) fail("leaf_index", "leaf_index is below tree_size");
  if (!sortedChains(a.chains)) fail("chains", "chains are sorted by chain, one entry each");
  if (!oneKind(a.chains.map((c) => c.chain)))
    fail("chains", "test networks only or mainnets only, never both");
  if (!realDate(a.period)) fail("period", "a date that exists");
};

/**
 * One signature's place in a batch (ADR-023 §4.1), `levyrail.receipt_anchor.v1`. `receipt_version`
 * and `kid` are labels that point at the matching entry of `signatures[]`; a verifier refuses an
 * entry whose labels differ from its JWS. `period` is a label, never a time claim: only a block's
 * time is one.
 */
export const ReceiptAnchor = z
  .object({
    schema: z.literal("levyrail.receipt_anchor.v1"),
    receipt_version: z.number().int().min(1),
    kid: ReceiptKid,
    ...entryShape,
  })
  .strict()
  .superRefine(checkEntry);
export type ReceiptAnchor = z.infer<typeof ReceiptAnchor>;

/**
 * A confirmation's anchor entry, `levyrail.confirmation_anchor.v1` (ADR-023 §4.1 as amended by
 * ADR-034's signing amendment): its labels are `confirmation_id` and `kid`. `[]` until confirmation
 * leaves enter the daily batch.
 */
export const ConfirmationAnchor = z
  .object({
    schema: z.literal("levyrail.confirmation_anchor.v1"),
    confirmation_id: z
      .string()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    kid: ReceiptKid,
    ...entryShape,
  })
  .strict()
  .superRefine(checkEntry);
export type ConfirmationAnchor = z.infer<typeof ConfirmationAnchor>;

/**
 * Only the action's own anchor entries, in the order of `signatures[]` (ADR-023 §4.1). `[]` means
 * not anchored yet, never an error.
 */
export const ReceiptAnchors = z
  .array(ReceiptAnchor)
  .max(1000)
  .refine((s) => new Set(s.map((x) => `${String(x.receipt_version)} ${x.kid}`)).size === s.length, {
    message: "a signature is anchored once",
  });

/**
 * `anchors[]` comes only with `signatures[]`, and each entry points at one of them, in their order
 * (ADR-023 §4.1). Absent while anchoring is `planned`.
 */
export const checkAnchorFields = (
  r: {
    signatures?: readonly { receipt_version: number; kid: string }[] | undefined;
    anchors?: readonly { receipt_version: number; kid: string }[] | undefined;
  },
  fail: (path: (string | number)[], message: string) => void,
): void => {
  if (r.anchors === undefined) return;
  if (r.signatures === undefined) {
    fail(["anchors"], "anchors come only with signatures");
    return;
  }
  const at = new Map(r.signatures.map((s, i) => [`${String(s.receipt_version)} ${s.kid}`, i]));
  let last = -1;
  r.anchors.forEach((a, i) => {
    const j = at.get(`${String(a.receipt_version)} ${a.kid}`);
    if (j === undefined) fail(["anchors", i], "an anchor points at a signature of this receipt");
    else if (j <= last) fail(["anchors", i], "anchors follow the order of signatures");
    else last = j;
  });
};

/** An EVM address (lower-case) or a Solana address (base58, case kept). */
const AnchorAddress = z.union([
  z.string().regex(/^0x[0-9a-f]{40}$/),
  z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/),
]);

/**
 * One published anchor address and its validity window (ADR-023 §5.4). A record from this address
 * counts only in a block whose time is at or after `from` and, when `until` is set, before it.
 */
export const AnchorAddressEntry = z
  .object({
    chain: AnchorChain,
    address: AnchorAddress,
    from: OutRfc3339,
    until: OutRfc3339.nullable(),
  })
  .strict()
  .superRefine((e, ctx) => {
    if (isEvm(e.chain) !== e.address.startsWith("0x"))
      ctx.addIssue({
        code: "custom",
        message: "an address of the chain's family",
        path: ["address"],
      });
    if (e.until !== null && Date.parse(e.until) <= Date.parse(e.from))
      ctx.addIssue({ code: "custom", message: "until is after from", path: ["until"] });
  });
export type AnchorAddressEntry = z.infer<typeof AnchorAddressEntry>;

/**
 * `GET /.well-known/levyrail-anchor-addresses.json` (ADR-023 §5.4): this deployment's issuer and
 * every anchor address it has used, old ones with their `until`, sorted by `chain` then `from`.
 * One chain's windows never overlap, so at most one entry of a chain is open (ADR-023 §5.4). A
 * verifier library never fetches it on its own; the caller passes the address and window it trusts.
 */
export const AnchorAddressesResponse = z
  .object({
    issuer: ReceiptIssuer,
    addresses: z
      .array(AnchorAddressEntry)
      .max(100)
      .superRefine((s, ctx) => {
        if (!oneKind(s.map((x) => x.chain)))
          ctx.addIssue({
            code: "custom",
            message: "test networks only or mainnets only, never both",
          });
        s.forEach((x, i) => {
          const prev = s[i - 1];
          if (prev === undefined) return;
          const fail = (message: string) => {
            ctx.addIssue({ code: "custom", message, path: [i] });
          };
          if (prev.chain !== x.chain) {
            if (prev.chain > x.chain) fail("sorted by chain, then by from");
          } else if (Date.parse(prev.from) >= Date.parse(x.from)) {
            fail("sorted by chain, then by from");
          } else if (prev.until === null || Date.parse(prev.until) > Date.parse(x.from)) {
            // one chain's windows never overlap, so at most one entry of a chain is open: the last
            fail("one chain's windows do not overlap: an entry ends before the next one starts");
          }
        });
      }),
  })
  .strict();
export type AnchorAddressesResponse = z.infer<typeof AnchorAddressesResponse>;

/** `LEVYRAIL_ANCHOR_ADDRESSES`'s size limit, in UTF-16 code units: 100 entries of ~250 characters, with room for spacing. */
export const MAX_ANCHOR_ADDRESSES_LENGTH = 32_768;

/**
 * Why a list of anchor addresses is refused. A fixed word, never a value of the list or a parser
 * message: a log line names only this.
 */
export type AnchorAddressListRefusal =
  | "environment_unknown"
  | "too_long"
  | "not_json"
  | "not_an_array"
  | "entry_invalid"
  | "network_not_allowed"
  | "list_invalid";

/**
 * `LEVYRAIL_ANCHOR_ADDRESSES` (ADR-023 §5.4), to become the one parser of the API and the worker
 * (#1651 step 2): a JSON array of {@link AnchorAddressEntry}, at most
 * {@link MAX_ANCHOR_ADDRESSES_LENGTH} UTF-16 code units.
 * `env` is `LEVYRAIL_ENV`: `production` names mainnets only, `staging` and `development` test
 * networks only, anything else names none. The entries come back sorted by chain, then `from`, and
 * checked as the `addresses` of {@link AnchorAddressesResponse}. A list is never trimmed: one entry
 * the contract refuses refuses the whole list. The issuer is not checked here: a caller that
 * publishes the list still parses the whole {@link AnchorAddressesResponse}.
 */
export function parseAnchorAddressList(
  raw: string,
  env: string | undefined,
):
  | { readonly ok: true; readonly addresses: AnchorAddressEntry[] }
  | { readonly ok: false; readonly reason: AnchorAddressListRefusal } {
  const bad = (reason: AnchorAddressListRefusal) => ({ ok: false, reason }) as const;
  if (env !== "production" && env !== "staging" && env !== "development")
    return bad("environment_unknown");
  if (raw.length > MAX_ANCHOR_ADDRESSES_LENGTH) return bad("too_long");
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return bad("not_json");
  }
  if (!Array.isArray(json)) return bad("not_an_array");
  const entries: AnchorAddressEntry[] = [];
  for (const item of json as unknown[]) {
    const e = AnchorAddressEntry.safeParse(item);
    if (!e.success) return bad("entry_invalid");
    entries.push(e.data);
  }
  // production names mainnets only; every other environment test networks only
  if (entries.some((e) => ANCHOR_TEST_CHAINS.includes(e.chain) === (env === "production")))
    return bad("network_not_allowed");
  entries.sort((a, b) =>
    a.chain < b.chain ? -1 : a.chain > b.chain ? 1 : Date.parse(a.from) - Date.parse(b.from),
  );
  const list = AnchorAddressesResponse.shape.addresses.safeParse(entries);
  return list.success ? { ok: true, addresses: list.data } : bad("list_invalid");
}

/**
 * One day of `GET /public/anchors` and `GET /public/anchors/{period}` (ADR-035 §6.1): what is
 * already public on chain or in a receipt, and nothing else (no leaf, salt, path or tenant data).
 */
export const PublicAnchorPeriod = z
  .object({
    period: Period,
    tree_size: z.number().int().min(MIN_ANCHOR_TREE_SIZE).max(MAX_ANCHOR_TREE_SIZE),
    root: Hex32,
    /** Sorted by `chain`, byte by byte; one entry per chain (ADR-023 §4.1). */
    chains: z.array(AnchorChainEntry).min(1).max(ANCHOR_CHAINS.length),
    /** Absent while the authority is off (ADR-035 §6.2: "No timestamp for this day"). */
    timestamp: AnchorTimestamp.optional(),
  })
  .strict()
  .superRefine((a, ctx) => {
    const fail = (path: string, message: string) => {
      ctx.addIssue({ code: "custom", message, path: [path] });
    };
    if ((a.tree_size & (a.tree_size - 1)) !== 0)
      fail("tree_size", "tree_size is a power of two (ADR-023 §2.2)");
    if (!sortedChains(a.chains)) fail("chains", "chains are sorted by chain, one entry each");
    if (!oneKind(a.chains.map((c) => c.chain)))
      fail("chains", "test networks only or mainnets only, never both");
    if (!realDate(a.period)) fail("period", "a date that exists");
  });
export type PublicAnchorPeriod = z.infer<typeof PublicAnchorPeriod>;

/** `GET /public/anchors` (ADR-035 §6.1): days newest first, each once, at most `limit`. */
export const PublicAnchorsResponse = z
  .object({
    periods: z
      .array(PublicAnchorPeriod)
      .max(100)
      .refine((s) => s.every((p, i) => i === 0 || (s[i - 1]?.period ?? "") > p.period), {
        message: "newest first, each day once",
      }),
  })
  .strict();
export type PublicAnchorsResponse = z.infer<typeof PublicAnchorsResponse>;

/** The query of `GET /public/anchors`: days strictly before `before` (UTC date), newest first. */
export const PublicAnchorsQuery = z
  .object({
    before: Period.refine(realDate, { message: "a date that exists" }).optional(),
    /** 1 to 100; 25 when absent, as every list (spec §1.9). */
    limit: z
      .string()
      .regex(/^([1-9][0-9]?|100)$/)
      .optional(),
  })
  .strict();
export type PublicAnchorsQuery = z.infer<typeof PublicAnchorsQuery>;
