// x402 wallet limits (ADR-009 §2.4, §2.5; docs/debut/f6-x402-wallet-limit-spec.md): the calls of
// migration 0060. Amounts are atomic units of the wallet's asset as `bigint` (never `number`,
// never cost, never through packages/money). The comparison against the limit exists once, in
// `wallet_hold()`; nothing here repeats it.
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { withOrg } from "../tenancy.js";
import { ActionError } from "./errors.js";

/** The one action type that takes a wallet hold. */
export const X402_PAYMENT_ACTION_TYPE = "x402.payment";

export interface WalletKey {
  readonly network: string;
  readonly asset: string;
  readonly wallet: string;
}

export interface WalletLimitInput extends WalletKey {
  /** `null`: no limit of that kind. Zero: the wallet may pay nothing. */
  readonly maxPerPayment: bigint | null;
  readonly maxPerDay: bigint | null;
  readonly maxPerMonth: bigint | null;
  /** `null`: any recipient. A list (at most 100, no duplicate): only these. */
  readonly allowedRecipients: readonly string[] | null;
}

export interface WalletLimit extends WalletLimitInput {
  /** The row's own counter (ADR-009a §2.1): 1 when created, +1 on every save. */
  readonly version: number;
  readonly updatedAt: Date;
  /** What counts against the limits today and this month (UTC, database clock). */
  readonly totals: {
    readonly heldToday: bigint;
    readonly spentToday: bigint;
    readonly heldThisMonth: bigint;
    readonly spentThisMonth: bigint;
  };
}

/** `set_wallet_limit()` refused the values: `invalid_wallet_key`, `invalid_amount`, `invalid_recipients`. */
export class WalletLimitInvalid extends Error {
  override readonly name = "WalletLimitInvalid";
  constructor(readonly reason: "invalid_wallet_key" | "invalid_amount" | "invalid_recipients") {
    super(reason);
  }
}

/**
 * The save was not made from the stored version (ADR-009a §2.2): an integer that is not the
 * row's version, an integer for a wallet with no row, or `null` for a wallet that has one.
 * Nothing was written. The route answers `409 version_conflict`.
 */
export class WalletVersionConflict extends Error {
  override readonly name = "WalletVersionConflict";
  constructor() {
    super("version_conflict");
  }
}

/** A proposal that `wallet_hold()` refused; nothing was written. */
export class WalletRefused extends ActionError {
  constructor(
    code: "wallet_not_registered" | "wallet_recipient_not_allowed" | "wallet_limit_exceeded",
    /** Of `wallet_limit_exceeded`: which limit. */
    readonly limit: "per_payment" | "per_day" | "per_month" | null,
    /** Of `per_day` and `per_month`: what proposals without an outcome hold of it, this wallet only. */
    readonly held: bigint | null,
  ) {
    super(code, code);
  }
}

const messages = (e: unknown): string[] => {
  const out: string[] = [];
  for (let x: unknown = e, depth = 0; x instanceof Error && depth < 8; x = x.cause, depth++)
    out.push(x.message);
  return out;
};

const REFUSAL =
  /^(wallet_not_registered|wallet_recipient_not_allowed|wallet_limit_exceeded): ?(?:(per_payment)|(per_day|per_month) held=(\d+))?/;

/** The refusal `wallet_hold()` raised, or null for any other error. */
export function walletRefusal(e: unknown): WalletRefused | null {
  for (const m of messages(e)) {
    const r = REFUSAL.exec(m);
    if (r === null) continue;
    const code = r[1] as
      "wallet_not_registered" | "wallet_recipient_not_allowed" | "wallet_limit_exceeded";
    if (code !== "wallet_limit_exceeded") return new WalletRefused(code, null, null);
    if (r[2] !== undefined) return new WalletRefused(code, "per_payment", null);
    if (r[3] !== undefined && r[4] !== undefined)
      return new WalletRefused(code, r[3] as "per_day" | "per_month", BigInt(r[4]));
  }
  return null;
}

const rowsOf = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};

/** The hold of an `x402.payment` proposal, inside the propose transaction. Raises on a refusal. */
export async function takeWalletHold(tx: Db, actionId: string): Promise<void> {
  await tx.execute(sql`select wallet_hold(${actionId}::uuid)`);
}

export type WalletRecheckRefusal = "wallet_limit_changed" | "wallet_hold_missing";

/**
 * ADR-009 §2.4a: the hold of an `x402.payment` action against its wallet's limits as they are
 * now, under the row locks of the budget and the limit row (kept to the end of the caller's transaction). Null
 * for an action that may go on, and for every other action type.
 */
export async function recheckWallet(
  tx: Db,
  actionId: string,
): Promise<WalletRecheckRefusal | null> {
  const [r] = await rowsOf<{ refusal: WalletRecheckRefusal | null }>(
    tx,
    sql`select wallet_recheck(${actionId}::uuid) as refusal`,
  );
  return r?.refusal ?? null;
}

interface LimitRow {
  network: string;
  asset: string;
  wallet: string;
  max_per_payment: string | null;
  max_per_day: string | null;
  max_per_month: string | null;
  allowed_recipients: string[] | null;
  updated_at: Date | string;
  version: number;
  held_today: string;
  spent_today: string;
  held_this_month: string;
  spent_this_month: string;
}
const big = (v: string | null): bigint | null => (v === null ? null : BigInt(v));
const limitOf = (r: LimitRow): WalletLimit => ({
  network: r.network,
  asset: r.asset,
  wallet: r.wallet,
  maxPerPayment: big(r.max_per_payment),
  maxPerDay: big(r.max_per_day),
  maxPerMonth: big(r.max_per_month),
  allowedRecipients: r.allowed_recipients,
  version: r.version,
  updatedAt: new Date(r.updated_at),
  totals: {
    heldToday: BigInt(r.held_today),
    spentToday: BigInt(r.spent_today),
    heldThisMonth: BigInt(r.held_this_month),
    spentThisMonth: BigInt(r.spent_this_month),
  },
});

/**
 * The largest total a wallet's read states: 10^78 - 1, the largest number an amount's 78 digits
 * hold. Holds cannot pass it (`wallet_hold`, 0101), but a spent hold counts the reported amount
 * when that is larger (0062), and a report is recorded, never refused: a spent total beyond it is
 * read as exactly this value. The stored events keep what was counted, and the wallet admits
 * no further hold that month.
 */
const TOTAL_CEILING = (10n ** 78n - 1n).toString();

/** The limits of `orgId`'s wallets with their totals, by wallet key; `limit` rows at most. */
const readLimits = (tx: Db, orgId: string, limit: number, key?: WalletKey) =>
  rowsOf<LimitRow>(
    tx,
    sql`with clock as (select (clock_timestamp() at time zone 'UTC')::date as d)
        select l.network, l.asset, l.wallet, l.max_per_payment::text, l.max_per_day::text,
               l.max_per_month::text, l.allowed_recipients, l.updated_at, l.version,
               coalesce(sum(s.amount) filter (where s.kind is null and s.day = c.d), 0)::text as held_today,
               least(coalesce(sum(s.counted_amount) filter (where s.kind = 'SPENT' and s.day = c.d), 0), ${TOTAL_CEILING}::numeric)::text as spent_today,
               coalesce(sum(s.amount) filter (where s.kind is null), 0)::text as held_this_month,
               least(coalesce(sum(s.counted_amount) filter (where s.kind = 'SPENT'), 0), ${TOTAL_CEILING}::numeric)::text as spent_this_month
          from wallet_limits l
          cross join clock c
          left join lateral (
            select w.amount, e.kind, e.counted_amount,
                   -- The day it counts in, as wallet_hold() has it (ADR-009 §2.4b).
                   case when t.action_id is null and e.kind is null then c.d
                        else coalesce(t.wallet_day, w.counted_day) end as day
              from wallet_spend w
              left join wallet_spend_events e on e.action_id = w.action_id and e.kind <> 'HELD'
              left join execution_tokens t on t.action_id = w.action_id
             where w.org_id = l.org_id and w.network = l.network and w.asset = l.asset
               and w.wallet = l.wallet
               and w.counted_day >= date_trunc('month', c.d::timestamp)::date - 31
          ) s on s.day >= date_trunc('month', c.d::timestamp)::date
             and s.day < (date_trunc('month', c.d::timestamp) + interval '1 month')::date
         where l.org_id = ${orgId}::uuid
           and (${key?.network ?? null}::text is null
                or (l.network = ${key?.network ?? null} and l.asset = ${key?.asset ?? null}
                    and l.wallet = ${key?.wallet ?? null}))
         group by l.org_id, l.network, l.asset, l.wallet
         order by l.network, l.asset, l.wallet
         limit ${limit}`,
  );

/** The wallets of exactly `orgId` (run inside `withOrg`), at most `limit`, and whether more exist. */
export async function listWalletLimits(
  tx: Db,
  orgId: string,
  limit = 100,
): Promise<{ data: WalletLimit[]; more: boolean }> {
  const rows = await readLimits(tx, orgId, limit + 1);
  return { data: rows.slice(0, limit).map(limitOf), more: rows.length > limit };
}

/**
 * Sets the limits of one wallet of `orgId` as its user `userId` (ADR-009 §2.4): the whole row is
 * replaced, and the change is appended to `wallet_limit_events` in the same transaction.
 * Throws {@link WalletLimitInvalid}; a user of another org is refused by the database.
 * It names no version: see `putWalletLimit` for what that means.
 */
export async function setWalletLimit(
  db: Db,
  orgId: string,
  userId: string,
  input: WalletLimitInput,
): Promise<WalletLimit> {
  return (await putWalletLimit(db, orgId, userId, input)).limit;
}

/**
 * {@link setWalletLimit}, and whether this write made the row (`created`) or replaced one: read
 * from the event the same call appended (`before` is null for a new row), in the same
 * transaction and under the row lock of the write, so it cannot race another writer.
 */
/**
 * `ifVersion` (ADR-009a §2.2): an integer replaces the row only if that is still its version;
 * `null` creates the row only. Otherwise {@link WalletVersionConflict}, and nothing is written.
 *
 * Left out: the save names the version the row has at that moment, read in the same
 * transaction (so it replaces whatever is there, as before 0081; a save that races another one
 * between the read and the write is a conflict too). That is for seeds and fixtures, and for
 * the route until its contract carries `if_version` (C3, on top of this); a session route must
 * pass the version the person saw.
 */
export async function putWalletLimit(
  db: Db,
  orgId: string,
  userId: string,
  input: WalletLimitInput,
  ifVersion?: number | null,
): Promise<{ limit: WalletLimit; created: boolean }> {
  const num = (v: bigint | null) => (v === null ? null : v.toString());
  const recipients =
    input.allowedRecipients === null
      ? sql`null::text[]`
      : sql`array[${sql.join(
          input.allowedRecipients.map((r) => sql`${r}`),
          sql`, `,
        )}]::text[]`;
  try {
    return await withOrg(db, orgId, async (tx) => {
      let from = ifVersion;
      if (from === undefined) {
        const [now] = await rowsOf<{ version: number }>(
          tx,
          sql`select version from wallet_limits
               where org_id = ${orgId}::uuid and network = ${input.network}
                 and asset = lower(${input.asset}) and wallet = lower(${input.wallet})`,
        );
        from = now?.version ?? null;
      }
      const [set] = await rowsOf<{ network: string; asset: string; wallet: string }>(
        tx,
        sql`select network, asset, wallet from set_wallet_limit(${userId}::uuid, ${input.network},
              ${input.asset}, ${input.wallet}, ${num(input.maxPerPayment)}::numeric,
              ${num(input.maxPerDay)}::numeric, ${num(input.maxPerMonth)}::numeric, ${recipients},
              ${from}::integer)`,
      );
      if (set === undefined) throw new Error("set_wallet_limit returned no row");
      const [r] = await readLimits(tx, orgId, 1, set);
      if (r === undefined) throw new Error("the wallet limit was not written");
      const [event] = await rowsOf<{ created: boolean }>(
        tx,
        sql`select e.before is null as created from wallet_limit_events e
             where e.org_id = ${orgId}::uuid and e.network = ${set.network}
               and e.asset = ${set.asset} and e.wallet = ${set.wallet}
             order by e.recorded_at desc, e.id desc limit 1`,
      );
      if (event === undefined) throw new Error("the wallet limit change was not recorded");
      return { limit: limitOf(r), created: event.created };
    });
  } catch (e) {
    // A create that lost to another under REPEATABLE READ or SERIALIZABLE (C4's nit on #964).
    for (let x: unknown = e, depth = 0; x instanceof Error && depth < 8; x = x.cause, depth++)
      if ((x as { code?: unknown }).code === "40001") throw new WalletVersionConflict();
    for (const m of messages(e)) {
      if (m.includes("wallet limit: version_conflict:")) throw new WalletVersionConflict();
      const r = /wallet limit: (invalid_wallet_key|invalid_amount|invalid_recipients):/.exec(m);
      if (r !== null)
        throw new WalletLimitInvalid(
          r[1] as "invalid_wallet_key" | "invalid_amount" | "invalid_recipients",
        );
    }
    throw e;
  }
}

/** The limit that applied at the hold and what was left after it; `null` is "no limit of that kind". */
export interface X402AppliedLimit {
  readonly maxPerPayment: bigint | null;
  readonly maxPerDay: bigint | null;
  readonly maxPerMonth: bigint | null;
  readonly leftToday: bigint | null;
  readonly leftThisMonth: bigint | null;
}

/** What the receipt's `x402` block is made of (ADR-009 §2.7), as the ledger holds it. */
export interface X402Receipt {
  readonly wallet: string;
  readonly network: string;
  readonly asset: string;
  readonly payTo: string;
  /** What the agent asked to pay: atomic units of `asset`. */
  readonly amount: bigint;
  /** From the snapshot taken at the hold: a later change of the limit does not change it. */
  readonly limit: X402AppliedLimit;
  /** The UTC day the amount counts in (`YYYY-MM-DD`): the day of the hold, not of the payment. */
  readonly countedDay: string;
  readonly state: "held" | "spent" | "released";
  /** Of `spent`: what counts against the day and the month (never below `amount`). */
  readonly countedAmount: bigint | null;
  /** What the agent said it paid, as stored (lower-case addresses); null without a report block. */
  readonly reported: {
    readonly network: string;
    readonly asset: string;
    readonly payer: string;
    readonly payTo: string;
    readonly amount: bigint;
    readonly transaction: string;
  } | null;
  /** Names of the reported fields that differ from the approved payment; empty when equal. */
  readonly mismatch: readonly string[];
}

/**
 * The wallet hold of an action of the session's org with its outcome and its report, or null
 * when the action has none (every other type, another tenant's action, an unknown id). Run
 * inside `withOrg`. Nothing here is evidence of a payment: the report is what the agent said.
 */
export async function readX402Receipt(tx: Db, actionId: string): Promise<X402Receipt | null> {
  const [r] = await rowsOf<{
    wallet: string;
    network: string;
    asset: string;
    pay_to: string;
    amount: string;
    counted_day: string;
    snap: Record<string, string | null>;
    kind: "SPENT" | "RELEASED" | null;
    counted_amount: string | null;
    r_network: string | null;
    r_asset: string | null;
    r_payer: string | null;
    r_pay_to: string | null;
    r_amount: string | null;
    r_transaction: string | null;
    mismatch: string[] | null;
  }>(
    tx,
    sql`select s.wallet, s.network, s.asset, s.pay_to, s.amount::text as amount,
               coalesce(t.wallet_day, s.counted_day)::text as counted_day, s.limit_snapshot as snap,
               e.kind, e.counted_amount::text as counted_amount,
               r.network as r_network, r.asset as r_asset, r.payer as r_payer,
               r.pay_to as r_pay_to, r.amount::text as r_amount, r.transaction as r_transaction,
               r.mismatch
          from wallet_spend s
          left join wallet_spend_events e on e.action_id = s.action_id and e.kind <> 'HELD'
          left join x402_reports r on r.action_id = s.action_id
          left join execution_tokens t on t.action_id = s.action_id
         where s.action_id = ${actionId}::uuid and s.org_id = app_current_org_id()`,
  );
  if (r === undefined) return null;
  const snap = (k: string): bigint | null => big(r.snap[k] ?? null);
  return {
    wallet: r.wallet,
    network: r.network,
    asset: r.asset,
    payTo: r.pay_to,
    amount: BigInt(r.amount),
    limit: {
      maxPerPayment: snap("max_per_payment"),
      maxPerDay: snap("max_per_day"),
      maxPerMonth: snap("max_per_month"),
      leftToday: snap("left_today"),
      leftThisMonth: snap("left_this_month"),
    },
    countedDay: r.counted_day,
    state: r.kind === null ? "held" : r.kind === "SPENT" ? "spent" : "released",
    countedAmount: big(r.counted_amount),
    reported:
      r.r_network === null ||
      r.r_asset === null ||
      r.r_payer === null ||
      r.r_pay_to === null ||
      r.r_amount === null ||
      r.r_transaction === null
        ? null
        : {
            network: r.r_network,
            asset: r.r_asset,
            payer: r.r_payer,
            payTo: r.r_pay_to,
            amount: BigInt(r.r_amount),
            transaction: r.r_transaction,
          },
    mismatch: r.mismatch ?? [],
  };
}
