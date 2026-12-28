import { z } from "zod";
import { AsciiId, Hash, OutRfc3339 } from "./common.js";

/**
 * The x402 payment and the wallet limits (ADR-009; docs/debut/f6-x402-wallet-limit-spec.md): the
 * block of a result report, the block of a receipt, and the two session routes that set and read
 * the limits of a wallet. Levyrail holds no key and no funds and sends nothing: the customer's
 * agent pays, and everything here is what it said or what a person allowed.
 *
 * An atomic amount is its own value type (ADR-009 §2.2): the smallest unit of a token, a decimal
 * string, never a JSON number, never converted and never added to a cost.
 */

/** `^(0|[1-9][0-9]{0,77})$`: an unsigned 256-bit integer, canonical (ADR-009 §2.2). */
export const AtomicAmount = z.string().regex(/^(0|[1-9][0-9]{0,77})$/, { abort: true });
export type AtomicAmount = z.infer<typeof AtomicAmount>;

/** 2^256 - 1. The pattern has no upper bound: 78 digits can say more, and the database refuses it. */
const UINT256_MAX = 2n ** 256n - 1n;

/** An EVM address in a request: `0x` and 40 hex digits, either case (the route lower-cases it). */
const AddressIn = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
/** The same in an answer: lower-case, as stored. */
export const AddressOut = z.string().regex(/^0x[0-9a-f]{40}$/);
/** CAIP-2 chain id, by shape only; the closed list is the route's (ADR-009 §2.3). */
export const Network = z.string().regex(/^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/);
/** An exact decimal string made by the server from atomic units; never rounded. */
const Decimal = z.string().regex(/^(0|[1-9][0-9]*)(\.[0-9]+)?$/);
/** A symbol of the closed list of assets (`USDC`); an open set. */
const AssetSymbol = z.string().regex(/^[A-Za-z0-9]{1,16}$/);
const Code = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/**
 * What the agent got back when it paid (ADR-009 §2.6), on `POST /v1/actions/{id}/result`. Checked
 * for form only: a report may name a network or an asset Levyrail does not list, and it is stored
 * as reported. Allowed for an `x402.payment` action only (the route answers `400 validation_failed`
 * for any other type). `transaction` is also the action's `external_action_id`.
 */
export const X402Report = z
  .object({
    network: Network,
    asset: AddressIn,
    payer: AddressIn,
    pay_to: AddressIn,
    // The pattern aborts first, so `BigInt` reads digits only.
    amount: AtomicAmount.refine((v) => BigInt(v) <= UINT256_MAX, {
      message: "an amount is at most 2^256 - 1",
    }),
    transaction: AsciiId,
  })
  .strict();
export type X402Report = z.infer<typeof X402Report>;

/** The same block as the receipt shows it: addresses as stored (lower-case). */
const ReportedPayment = z
  .object({
    network: Network,
    asset: AddressOut,
    payer: AddressOut,
    pay_to: AddressOut,
    amount: AtomicAmount,
    transaction: AsciiId,
  })
  .strict();

/** The three limits of a wallet and its recipient list; `null` is "no limit of that kind". */
const Limits = {
  max_per_payment: AtomicAmount.nullable(),
  max_per_day: AtomicAmount.nullable(),
  max_per_month: AtomicAmount.nullable(),
};

/** The limit that applied at the hold and what was left after it (ADR-009 §2.7). */
const AppliedLimit = z
  .object({
    ...Limits,
    /** Of the day's limit after this hold; `null` when the wallet has no day limit. */
    left_today: AtomicAmount.nullable(),
    /** Of the month's limit after this hold; `null` when the wallet has no month limit. */
    left_this_month: AtomicAmount.nullable(),
  })
  .strict();

/**
 * The receipt's `x402` block (ADR-009 §2.7): what the agent asked to pay, the limit that applied,
 * and what it reported. `null` on a receipt of any other type. Nothing in this block can make a
 * receipt `VERIFIED`: only a passing `chain_payment` read can (hard rule 6; spec §4.14a,
 * `planned`).
 */
export const ReceiptX402 = z
  .object({
    wallet: AddressOut,
    network: Network,
    asset: AddressOut,
    pay_to: AddressOut,
    /** The `https` URL that was paid for: origin and path; a query is never stored as text. */
    resource: z
      .string()
      .regex(/^https:\/\//)
      .max(2048),
    /**
     * SHA-256 (lower-case hex) of the text after the first `?` of the URL the agent gave, exactly as
     * sent. Present only when the URL had a query: absent on a receipt that predates it and when
     * there was none. It binds the approval to the query without storing it (ADR-009 §2.3a).
     */
    resource_query_sha256: Hash.nullable().optional(),
    /** What the agent asked to pay: atomic units of `asset`. */
    amount: AtomicAmount,
    /** The same, in the asset's decimals, exact and unrounded; made by the server. */
    amount_display: Decimal,
    /** From the closed list of assets (`USDC`); an open set. */
    asset_symbol: AssetSymbol,
    limit: AppliedLimit,
    /**
     * The UTC day this amount counts in: the day of the hold, not of the payment. A payment held at
     * 23:59 and paid the next day counts on the earlier day.
     */
    counted_day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    state: z.enum(["held", "spent", "released"]),
    /** The report, or `null` before one. */
    reported: ReportedPayment.nullable(),
    /** Names of the reported fields that differ from the approved snapshot; empty when equal. */
    mismatch: z.array(Code).max(8),
    /** A fixed code: `not_sent_by_levyrail`. An open set. */
    note: Code,
    /**
     * True for a test network's token (the closed list): not real money, never signed or
     * published. Absent before it ships (`planned`, spec §4.14a).
     */
    testnet: z.boolean().optional(),
  })
  .strict();
export type ReceiptX402 = z.infer<typeof ReceiptX402>;

/* ---- the limits of a wallet: session routes of a person of the org (ADR-009 §2.7) ---- */

const AllowedRecipients = z.array(AddressIn).max(100).nullable();

/**
 * A wallet limit's own counter (ADR-009a §2.1): 1 when the row is created, +1 on every save. The
 * database keeps it in a 32-bit `integer`, so a larger value is never a stored version.
 */
const LimitVersion = z.number().int().min(1).max(2147483647);

/** `PUT /v1/wallets/limits`: the whole object; one wallet key; `null` is no limit of that kind. */
export const SetWalletLimitRequest = z
  .object({
    network: Network,
    asset: AddressIn,
    wallet: AddressIn,
    ...Limits,
    /** `null` allows any recipient; a list allows only these (at most 100, no duplicate). */
    allowed_recipients: AllowedRecipients,
    /**
     * Required (ADR-009a §2.2): the `version` this save was made from, so the row is replaced only
     * if it is still that one; `null` creates the row only (the wallet has none). Otherwise
     * `409 version_conflict`, and nothing is written.
     */
    if_version: LimitVersion.nullable(),
  })
  .strict()
  .superRefine((r, ctx) => {
    if (r.allowed_recipients === null) return;
    const seen = new Set(r.allowed_recipients.map((a) => a.toLowerCase()));
    if (seen.size !== r.allowed_recipients.length)
      ctx.addIssue({
        code: "custom",
        path: ["allowed_recipients"],
        message: "a recipient is listed once",
      });
  });
export type SetWalletLimitRequest = z.infer<typeof SetWalletLimitRequest>;

/** What counts against a wallet's limits today and this month (UTC), by the database's clock. */
const WalletTotals = z
  .object({
    held_today: AtomicAmount,
    spent_today: AtomicAmount,
    held_this_month: AtomicAmount,
    spent_this_month: AtomicAmount,
  })
  .strict();

/** One wallet's limits and totals. Never another tenant's or another wallet's figures. */
export const WalletLimit = z
  .object({
    network: Network,
    asset: AddressOut,
    wallet: AddressOut,
    ...Limits,
    allowed_recipients: z.array(AddressOut).max(100).nullable(),
    totals: WalletTotals,
    updated_at: OutRfc3339,
    /** The row's version (ADR-009a §2.1): what the next `PUT` sends as `if_version`. */
    version: LimitVersion,
  })
  .strict();
export type WalletLimit = z.infer<typeof WalletLimit>;

/** One asset of the closed list (ADR-009 §2.3): what `PUT /v1/wallets/limits` accepts. */
export const X402ListedAsset = z
  .object({
    network: Network,
    asset: AddressOut,
    symbol: AssetSymbol,
    /** Decimals of the atomic unit, for display only. */
    decimals: z.number().int().min(0).max(36),
    /** A test network's token: not real money. */
    testnet: z.boolean(),
  })
  .strict();
export type X402ListedAsset = z.infer<typeof X402ListedAsset>;

/**
 * `GET /v1/wallets/limits`: the org's wallets, at most 100, and the closed list of assets.
 * `assets` is absent from a server that predates it.
 */
export const WalletLimitList = z
  .object({
    data: z.array(WalletLimit).max(100),
    more: z.boolean(),
    assets: z.array(X402ListedAsset).max(100).optional(),
  })
  .strict();
export type WalletLimitList = z.infer<typeof WalletLimitList>;

/**
 * The reasons of an `unknown` `chain_payment` result (ADR-019 §2.2, ADR-019a §3a.5, spec §4.14a).
 * An open set for a client; the server writes only these. `planned`.
 */
export const CHAIN_PAYMENT_REASONS = [
  "network_disabled",
  "no_sources",
  "source_unreachable",
  "source_unusable",
  "sources_disagree",
  "not_found",
  "unsupported_transaction_version",
  "unsupported_transaction",
  "pending_finality",
  "clock_anomaly",
  "unbound_transfer",
  "unsupported_signer",
  "unsupported_destination",
  "binding_unconfirmed",
  "refund_in_transaction",
  "split_payment",
  "multiple_matches",
  "finality_timeout",
  "recheck_limit",
] as const;
/** What a `fail` names (ADR-019a §3a.2, §3a.5); a payer that differs is never a `fail`. */
export const CHAIN_PAYMENT_FAILED = ["payee", "amount", "failed_transaction"] as const;

/** An EVM address (lower-case) or a Solana address (base58, case kept, ADR-019a §3.1). */
// A shape check only: the route decodes a Solana address to exactly 32 bytes (ADR-019a §3.1).
const SolanaAddress = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
const ChainAddress = z.union([AddressOut, SolanaAddress]);
/**
 * The operator label of a source (ADR-019 §2.6): never its URL, and no dot, so that it can never
 * hold a host name, whose subdomain some providers use for the key.
 */
const SourceLabel = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
/** A decimal string of a Base block number or a Solana slot. */
const BlockNumber = z.string().regex(/^(0|[1-9][0-9]{0,19})$/);
/** A Solana instruction index. */
const Index = z.number().int().min(0).max(65535);
/** A Base log index is block-wide: a wide bound. */
const LogIndex = z
  .number()
  .int()
  .min(0)
  .max(2 ** 31 - 1);

/**
 * The part of the evidence that only one chain family has (ADR-019 §2.8 `chain_specific`, ADR-019a
 * §3.5, §4(c)). Base: the `Transfer` log index and the Builder Code read, which is information
 * only and never part of the result. Solana: the instruction's outer and inner index, and the
 * transaction's `recentBlockhash` (ADR-019a §3a.6): the block identity is the slot, since
 * `getTransaction` names no block hash, and the recent blockhash is not the block it landed in.
 */
const ChainSpecific = z.discriminatedUnion("family", [
  z
    .object({
      family: z.literal("evm"),
      log_index: LogIndex,
      builder_codes: z
        .object({
          /** The one source the read came from. */
          source: SourceLabel,
          read: z.enum(["ok", "unavailable"]),
          /** `null` exactly when the read is `unavailable`. */
          present: z.boolean().nullable(),
          levyrail_in_s: z.boolean().nullable(),
        })
        .strict()
        .nullable(),
    })
    .strict(),
  z
    .object({
      family: z.literal("solana"),
      outer: Index,
      inner: Index.nullable(),
      recent_blockhash: SolanaAddress,
    })
    .strict(),
]);

/**
 * The private evidence of `chain_payment` (ADR-019 §2.8, ADR-019a §3.5, §3a.6, §3a.8, §4(c); spec
 * §4.14a). A field the read did not reach is `null`. No source URL or key, ever: a source is its
 * label, the schema version of its full reading and that reading's SHA-256; the full reading is
 * stored with the result and not shown. `planned`.
 */
export const ChainPaymentEvidence = z
  .object({
    network: Network,
    /**
     * The transaction id as reported; a well-formed Base hash lower-cased (ADR-019a §3a.8).
     * `null` only when the succeeded report named none (ADR-019a §3a.9).
     */
    transaction: AsciiId.nullable(),
    /**
     * Base: the block number and its hash. Solana: `number` is the slot, the block's identity, and
     * `hash` is `null` (ADR-019a §3a.6; the recent blockhash is in `chain_specific`).
     */
    block: z.object({ number: BlockNumber, hash: AsciiId.nullable() }).strict().nullable(),
    chain_specific: ChainSpecific.nullable(),
    /**
     * On both families the owners, never a token account: on Base the addresses themselves, on
     * Solana the owners of the token accounts (the wallet and `pay_to` for a pass).
     */
    payer: ChainAddress.nullable(),
    payee: ChainAddress.nullable(),
    asset: ChainAddress.nullable(),
    amount: AtomicAmount.nullable(),
    /** The action's payment nonce, as on the token response. */
    nonce: z.string().regex(/^0x[0-9a-f]{64}$/),
    /** Whether the transfer was bound to it; `null` when no transfer was reached. */
    nonce_matched: z.boolean().nullable(),
    final: z.boolean().nullable(),
    sources: z
      .array(
        z
          .object({
            label: SourceLabel,
            reading_version: z.number().int().min(1).nullable(),
            reading_sha256: Hash.nullable(),
          })
          .strict(),
      )
      .max(2),
    /** An open set for a client (spec §1.9); the server writes only `CHAIN_PAYMENT_REASONS`. */
    reason: z.enum(CHAIN_PAYMENT_REASONS).nullable(),
    failed: z.array(z.enum(CHAIN_PAYMENT_FAILED)).max(2),
    /** When the read was made, as every check says. */
    fetched_at: OutRfc3339,
  })
  .strict();
export type ChainPaymentEvidence = z.infer<typeof ChainPaymentEvidence>;

/** Whether a chain address has the form of the network's family. */
export const chainAddressFits = (network: string, address: string): boolean =>
  network.startsWith("eip155:")
    ? AddressOut.safeParse(address).success
    : network.startsWith("solana:")
      ? SolanaAddress.safeParse(address).success
      : false;
