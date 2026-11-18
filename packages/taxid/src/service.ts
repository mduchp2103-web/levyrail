import { type Db, partyTaxIds, taxIdChecks, withOrg } from "@levyrail/db";
import { and, asc, desc, eq } from "drizzle-orm";
import { type Clock, systemClock } from "./clock.js";
import { type EuVatPrefix, parseVatNumber, viesPrefixForJurisdiction } from "./formats.js";
import { ViesLimiter } from "./limiter.js";
import {
  type FilteredReply,
  type ViesClient,
  type Interpretation,
  interpretViesReply,
} from "./vies.js";

export interface TaxIdConfig {
  /** A `valid` result younger than this is reused instead of asking VIES again. */
  reuseValidForMs: number;
  retry: {
    /** First wait after an "unavailable"; doubles each time. */
    baseDelayMs: number;
    maxDelayMs: number;
    /** Retrying stops this long after the first "unavailable" of a streak. */
    deadlineMs: number;
  };
  rateLimit: { maxConcurrent: number; minIntervalMs: number };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const DEFAULT_CONFIG: TaxIdConfig = {
  reuseValidForMs: 24 * HOUR,
  retry: { baseDelayMs: 5 * MINUTE, maxDelayMs: 6 * HOUR, deadlineMs: 48 * HOUR },
  rateLimit: { maxConcurrent: 2, minIntervalMs: 500 },
};

export type TaxIdStatus = "unverified" | "valid" | "invalid" | "pending";

export class TaxIdNotFoundError extends Error {
  override readonly name = "TaxIdNotFoundError";
}

/** The stored row cannot be checked as it stands (e.g. prefix and jurisdiction disagree). */
export class TaxIdDataError extends Error {
  override readonly name = "TaxIdDataError";
}

/** VIES refused the seller's own VAT number, or it is not an EU number. Not the buyer's fault. */
export class RequesterRejectedError extends Error {
  override readonly name = "RequesterRejectedError";
}

export interface RetryPlan {
  /** Next attempt, or null once the deadline has passed. */
  nextAttemptAt: Date | null;
  deadline: Date;
  expired: boolean;
  attempts: number;
}

export interface ReusedFrom {
  checkId: string;
  checkedAt: Date;
  consultationRef: string | null;
}

export type CheckOutcome =
  | {
      status: "valid" | "invalid";
      reused: false;
      checkId: string;
      /** The new party_tax_ids version written for this check. */
      versionId: string;
      checkedAt: Date;
      consultationRef: string | null;
      traderName: string | null;
      traderAddress: string | null;
    }
  /** A recent `valid` result was reused; `reusedFrom` says from when. */
  | { status: "valid"; reused: true; reusedFrom: ReusedFrom }
  | {
      status: "unavailable";
      reused: false;
      checkId: string;
      /** The new party_tax_ids version (status pending) written for this check. */
      versionId: string;
      checkedAt: Date;
      reason: string;
      retry: RetryPlan;
    }
  | { status: "invalid_format"; reason: string }
  | { status: "not_supported"; prefix: string };

export interface RetryRun {
  /** Retries made in this run, with their outcomes. */
  retried: CheckOutcome[];
  /**
   * Tax ids that could not be checked within the deadline and stay `unavailable`: to be reported.
   * `partyTaxIdId` is the newest version, the one carrying the pending status.
   */
  expired: { partyTaxIdId: string; taxId: string; since: Date; deadline: Date }[];
  /** Tax ids waiting for their next attempt. */
  waiting: number;
}

export interface TaxIdStatusAt {
  status: TaxIdStatus;
  validatedAt: Date | null;
  consultationRef: string | null;
  validationSource: string | null;
  /** The party_tax_ids row that carries this status; null when nothing was known yet. */
  partyTaxIdRowId: string | null;
}

type PartyTaxIdRow = typeof partyTaxIds.$inferSelect;
type CheckRow = typeof taxIdChecks.$inferSelect;

const chainWhere = (row: PartyTaxIdRow) =>
  and(
    eq(partyTaxIds.partyId, row.partyId),
    eq(partyTaxIds.jurisdictionCode, row.jurisdictionCode),
    eq(partyTaxIds.taxId, row.taxId),
  );

async function loadRow(db: Db, partyTaxIdId: string): Promise<PartyTaxIdRow> {
  const [row] = await db.select().from(partyTaxIds).where(eq(partyTaxIds.id, partyTaxIdId));
  if (row === undefined) throw new TaxIdNotFoundError(`No party_tax_ids row ${partyTaxIdId}`);
  return row;
}

/** All versions of one tax id, oldest first. A status change is a new version, never an UPDATE. */
async function chainRows(db: Db, row: PartyTaxIdRow): Promise<PartyTaxIdRow[]> {
  return db
    .select()
    .from(partyTaxIds)
    .where(chainWhere(row))
    .orderBy(asc(partyTaxIds.recordedAt), asc(partyTaxIds.id));
}

/** Checks of one tax id (through any of its versions), newest first. */
async function chainChecks(db: Db, row: PartyTaxIdRow): Promise<CheckRow[]> {
  const rows = await db
    .select({ c: taxIdChecks })
    .from(taxIdChecks)
    .innerJoin(partyTaxIds, eq(taxIdChecks.partyTaxIdId, partyTaxIds.id))
    .where(chainWhere(row))
    .orderBy(desc(taxIdChecks.checkedAt), desc(taxIdChecks.recordedAt), desc(taxIdChecks.id));
  return rows.map((r) => r.c);
}

/** Consecutive "unavailable" results at the head of a newest-first list. */
function unavailableStreak(checks: readonly CheckRow[]): CheckRow[] {
  const out: CheckRow[] = [];
  for (const c of checks) {
    if (c.result !== "unavailable") break;
    out.push(c);
  }
  return out;
}

export function retryPlan(streakNewestFirst: readonly CheckRow[], config: TaxIdConfig): RetryPlan {
  const last = streakNewestFirst[0];
  const first = streakNewestFirst[streakNewestFirst.length - 1];
  if (last === undefined || first === undefined) throw new RangeError("Empty unavailable streak");
  const attempts = streakNewestFirst.length;
  const deadline = new Date(first.checkedAt.getTime() + config.retry.deadlineMs);
  if (last.checkedAt.getTime() >= deadline.getTime()) {
    return { nextAttemptAt: null, deadline, expired: true, attempts };
  }
  const delay = Math.min(config.retry.baseDelayMs * 2 ** (attempts - 1), config.retry.maxDelayMs);
  const next = Math.min(last.checkedAt.getTime() + delay, deadline.getTime());
  return { nextAttemptAt: new Date(next), deadline, expired: false, attempts };
}

/** The number to send to VIES, from a stored row (prefix may be stored or implied by the jurisdiction). */
function subjectOf(row: PartyTaxIdRow) {
  const prefixed = /^[A-Za-z]{2}/.test(row.taxId);
  const implied = viesPrefixForJurisdiction(row.jurisdictionCode);
  const parsed = parseVatNumber(
    prefixed || implied === undefined ? row.taxId : implied + row.taxId,
  );
  if (parsed.kind === "eu" && parsed.jurisdictionCode !== row.jurisdictionCode) {
    throw new TaxIdDataError(
      `Tax id ${row.taxId} has prefix ${parsed.prefix} but the row says jurisdiction ${row.jurisdictionCode}`,
    );
  }
  return parsed;
}

const UNAVAILABLE_NETWORK: FilteredReply = { httpStatus: 0, errors: ["NETWORK_OR_TIMEOUT"] };

export interface TaxIdService {
  /**
   * Checks one stored tax id against VIES with the seller's VAT number as requester.
   * Writes (append-only) one `tax_id_checks` row and one new `party_tax_ids` row per VIES
   * consultation; nothing is written when the format is wrong, the country is not
   * supported, or a recent `valid` result is reused.
   */
  checkPartyTaxId(args: {
    orgId: string;
    partyTaxIdId: string;
    requesterTaxId: string;
  }): Promise<CheckOutcome>;
  /** Retries the tax ids whose latest check was "unavailable" and whose next attempt is due. */
  processRetries(args: { orgId: string }): Promise<RetryRun>;
}

export function createTaxIdService(options: {
  db: Db;
  vies: ViesClient;
  clock?: Clock;
  config?: Partial<TaxIdConfig>;
  limiter?: ViesLimiter;
}): TaxIdService {
  const { db, vies } = options;
  const clock = options.clock ?? systemClock;
  const config: TaxIdConfig = {
    ...DEFAULT_CONFIG,
    ...options.config,
    retry: { ...DEFAULT_CONFIG.retry, ...options.config?.retry },
    rateLimit: { ...DEFAULT_CONFIG.rateLimit, ...options.config?.rateLimit },
  };
  const limiter = options.limiter ?? new ViesLimiter(config.rateLimit, clock);

  async function consult(
    subject: { prefix: EuVatPrefix; national: string },
    requester: { prefix: EuVatPrefix; national: string },
  ): Promise<Interpretation> {
    try {
      const reply = await limiter.run(() =>
        vies.check({
          countryCode: subject.prefix,
          vatNumber: subject.national,
          requesterCountryCode: requester.prefix,
          requesterVatNumber: requester.national,
        }),
      );
      return interpretViesReply(reply);
    } catch (err) {
      const reason = `network error: ${err instanceof Error ? err.message : String(err)}`;
      return { outcome: "unavailable", reason, raw: UNAVAILABLE_NETWORK };
    }
  }

  async function checkPartyTaxId(args: {
    orgId: string;
    partyTaxIdId: string;
    requesterTaxId: string;
  }): Promise<CheckOutcome> {
    const requester = parseVatNumber(args.requesterTaxId);
    if (requester.kind !== "eu") {
      throw new RequesterRejectedError(
        `The requester VAT number ${args.requesterTaxId} is not a well-formed EU VAT number`,
      );
    }

    const { row, latest } = await withOrg(db, args.orgId, async (tx) => {
      const found = await loadRow(tx, args.partyTaxIdId);
      return { row: found, latest: (await chainChecks(tx, found))[0] };
    });

    const subject = subjectOf(row);
    if (subject.kind === "invalid_format")
      return { status: "invalid_format", reason: subject.reason };
    if (subject.kind === "not_supported")
      return { status: "not_supported", prefix: subject.prefix };

    // Reuse a recent "valid" for the same requester, and say from when it is.
    if (
      latest?.result === "valid" &&
      latest.requesterTaxId === requester.vatNumber &&
      clock.now().getTime() - latest.checkedAt.getTime() < config.reuseValidForMs
    ) {
      return {
        status: "valid",
        reused: true,
        reusedFrom: {
          checkId: latest.id,
          checkedAt: latest.checkedAt,
          consultationRef: latest.consultationRef,
        },
      };
    }

    const result = await consult(subject, requester);
    if (result.outcome === "invalid_input") {
      return {
        status: "invalid_format",
        reason: "VIES rejected the number as malformed (INVALID_INPUT)",
      };
    }
    if (result.outcome === "requester_rejected") {
      throw new RequesterRejectedError(
        `VIES rejected the requester VAT number ${requester.vatNumber} (INVALID_REQUESTER_INFO)`,
      );
    }

    const checkedAt = clock.now();
    return withOrg(db, args.orgId, async (tx) => {
      // Re-read inside the write transaction: the newest version is the one to continue from.
      const versions = await chainRows(tx, row);
      const current = versions[versions.length - 1] ?? row;
      const status: TaxIdStatus =
        result.outcome === "valid" ? "valid" : result.outcome === "invalid" ? "invalid" : "pending";
      const consultationRef = result.outcome === "unavailable" ? null : result.consultationRef;

      const [version] = await tx
        .insert(partyTaxIds)
        .values({
          partyId: current.partyId,
          jurisdictionCode: current.jurisdictionCode,
          taxId: current.taxId,
          validationStatus: status,
          validationSource: "vies",
          consultationRef,
          validatedAt: checkedAt,
          validFrom: current.validFrom,
          validTo: current.validTo,
        })
        .returning({ id: partyTaxIds.id });
      if (version === undefined) throw new Error("party_tax_ids insert returned no row");

      const [check] = await tx
        .insert(taxIdChecks)
        .values({
          partyTaxIdId: version.id,
          checkedAt,
          service: "vies",
          result:
            result.outcome === "valid" || result.outcome === "invalid"
              ? result.outcome
              : "unavailable",
          consultationRef,
          requesterTaxId: requester.vatNumber,
          traderName: result.outcome === "unavailable" ? null : result.traderName,
          traderAddress: result.outcome === "unavailable" ? null : result.traderAddress,
          rawResponse: result.raw,
        })
        .returning();
      if (check === undefined) throw new Error("tax_id_checks insert returned no row");

      if (result.outcome === "unavailable") {
        const plan = retryPlan(unavailableStreak(await chainChecks(tx, row)), config);
        return {
          status: "unavailable",
          reused: false,
          checkId: check.id,
          versionId: version.id,
          checkedAt,
          reason: result.reason,
          retry: plan,
        };
      }
      return {
        status: result.outcome,
        reused: false,
        checkId: check.id,
        versionId: version.id,
        checkedAt,
        consultationRef,
        traderName: result.traderName,
        traderAddress: result.traderAddress,
      };
    });
  }

  async function processRetries(args: { orgId: string }): Promise<RetryRun> {
    const candidates = await withOrg(db, args.orgId, async (tx) => {
      // The newest check of every tax id; the ones that are still "unavailable" are the queue.
      const newest = await tx
        .selectDistinctOn([partyTaxIds.partyId, partyTaxIds.jurisdictionCode, partyTaxIds.taxId], {
          row: partyTaxIds,
          check: taxIdChecks,
        })
        .from(taxIdChecks)
        .innerJoin(partyTaxIds, eq(taxIdChecks.partyTaxIdId, partyTaxIds.id))
        .orderBy(
          partyTaxIds.partyId,
          partyTaxIds.jurisdictionCode,
          partyTaxIds.taxId,
          desc(taxIdChecks.checkedAt),
          desc(taxIdChecks.recordedAt),
          desc(taxIdChecks.id),
        );
      const out: { row: PartyTaxIdRow; check: CheckRow; plan: RetryPlan; since: Date }[] = [];
      for (const n of newest) {
        if (n.check.result !== "unavailable") continue;
        const streak = unavailableStreak(await chainChecks(tx, n.row));
        const since = streak[streak.length - 1]?.checkedAt;
        if (since === undefined) continue;
        out.push({ row: n.row, check: n.check, plan: retryPlan(streak, config), since });
      }
      return out;
    });

    const run: RetryRun = { retried: [], expired: [], waiting: 0 };
    const now = clock.now().getTime();
    for (const c of candidates) {
      if (c.plan.expired) {
        run.expired.push({
          partyTaxIdId: c.row.id,
          taxId: c.row.taxId,
          since: c.since,
          deadline: c.plan.deadline,
        });
      } else if (c.plan.nextAttemptAt !== null && c.plan.nextAttemptAt.getTime() <= now) {
        const outcome = await checkPartyTaxId({
          orgId: args.orgId,
          partyTaxIdId: c.row.id,
          requesterTaxId: c.check.requesterTaxId,
        });
        run.retried.push(outcome);
        if (outcome.status === "unavailable" && outcome.retry.expired) {
          run.expired.push({
            partyTaxIdId: outcome.versionId,
            taxId: c.row.taxId,
            since: c.since,
            deadline: outcome.retry.deadline,
          });
        }
      } else {
        run.waiting++;
      }
    }
    return run;
  }

  return { checkPartyTaxId, processRetries };
}

/**
 * The status of a tax id as known at `at`: that of the newest version validated at or before
 * `at`; `unverified` if no check had happened yet. Pass a transaction from `withOrg` to stay
 * inside the tenant. This is knowledge as of `at`, not a statement that the number was valid
 * on that day: a later check does not change what was known earlier.
 */
export async function getTaxIdStatusAt(
  db: Db,
  partyTaxIdId: string,
  at: Date,
): Promise<TaxIdStatusAt> {
  const rows = await chainRows(db, await loadRow(db, partyTaxIdId));
  let best: PartyTaxIdRow | undefined;
  for (const r of rows) {
    if (r.validatedAt === null || r.validatedAt.getTime() > at.getTime()) continue;
    if (best?.validatedAt === undefined || best.validatedAt === null) {
      best = r;
      continue;
    }
    // Later validation wins; on a tie, the version recorded later.
    const d = r.validatedAt.getTime() - best.validatedAt.getTime();
    if (d > 0 || (d === 0 && r.recordedAt.getTime() >= best.recordedAt.getTime())) best = r;
  }
  if (best === undefined) {
    return {
      status: "unverified",
      validatedAt: null,
      consultationRef: null,
      validationSource: null,
      partyTaxIdRowId: null,
    };
  }
  return {
    status: best.validationStatus,
    validatedAt: best.validatedAt,
    consultationRef: best.consultationRef,
    validationSource: best.validationSource,
    partyTaxIdRowId: best.id,
  };
}
