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
 * now, under the row lock of the limit row (kept to the end of the caller's transaction). Null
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
  updatedAt: new Date(r.updated_at),
  totals: {
    heldToday: BigInt(r.held_today),
    spentToday: BigInt(r.spent_today),
    heldThisMonth: BigInt(r.held_this_month),
    spentThisMonth: BigInt(r.spent_this_month),
  },
});

/** The limits of `orgId`'s wallets with their totals, by wallet key; `limit` rows at most. */
const readLimits = (tx: Db, orgId: string, limit: number, key?: WalletKey) =>
  rowsOf<LimitRow>(
    tx,
    sql`with clock as (select (clock_timestamp() at time zone 'UTC')::date as d)
        select l.network, l.asset, l.wallet, l.max_per_payment::text, l.max_per_day::text,
               l.max_per_month::text, l.allowed_recipients, l.updated_at,
               coalesce(sum(s.amount) filter (where e.kind is null and s.counted_day = c.d), 0)::text as held_today,
               coalesce(sum(e.counted_amount) filter (where e.kind = 'SPENT' and s.counted_day = c.d), 0)::text as spent_today,
               coalesce(sum(s.amount) filter (where e.kind is null), 0)::text as held_this_month,
               coalesce(sum(e.counted_amount) filter (where e.kind = 'SPENT'), 0)::text as spent_this_month
          from wallet_limits l
          cross join clock c
          left join wallet_spend s on s.org_id = l.org_id and s.network = l.network
            and s.asset = l.asset and s.wallet = l.wallet
            and s.counted_day >= date_trunc('month', c.d::timestamp)::date
            and s.counted_day < (date_trunc('month', c.d::timestamp) + interval '1 month')::date
          left join wallet_spend_events e on e.action_id = s.action_id and e.kind <> 'HELD'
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
export async function putWalletLimit(
  db: Db,
  orgId: string,
  userId: string,
  input: WalletLimitInput,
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
      const [set] = await rowsOf<{ network: string; asset: string; wallet: string }>(
        tx,
        sql`select network, asset, wallet from set_wallet_limit(${userId}::uuid, ${input.network},
              ${input.asset}, ${input.wallet}, ${num(input.maxPerPayment)}::numeric,
              ${num(input.maxPerDay)}::numeric, ${num(input.maxPerMonth)}::numeric, ${recipients})`,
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
    for (const m of messages(e)) {
      const r = /wallet limit: (invalid_wallet_key|invalid_amount|invalid_recipients):/.exec(m);
      if (r !== null)
        throw new WalletLimitInvalid(
          r[1] as "invalid_wallet_key" | "invalid_amount" | "invalid_recipients",
        );
    }
    throw e;
  }
}
