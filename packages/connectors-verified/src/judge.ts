import { isTime, parseTime } from "./common.js";
import type { ConnectorCheckRead, ConnectorRead } from "./port.js";

/** A refund of any provider, reduced to what the checks of spec §4a compare. */
export interface Candidate {
  readonly id: string;
  /** The payment or order the object says it belongs to. */
  readonly parent: string | null;
  readonly amount_minor: string;
  readonly currency: string;
  readonly status: string;
  readonly created_at: string;
}

export interface Expected {
  readonly provider: string;
  /** The payment or order the payload names. */
  readonly parent: string;
  readonly amount_minor: string;
  readonly currency: string;
  /** The provider's word for a refund that went through (`succeeded`, `success`). */
  readonly success: string;
}

type Matched = "reported" | "search";

const evidence = (
  provider: string,
  verdict: "pass" | "mismatch" | "unknown",
  o: Candidate | null,
  extra: { failed?: string; error?: string; matched_by?: Matched } = {},
) => ({
  provider,
  verdict,
  object_id: o?.id ?? null,
  object_status: o?.status ?? null,
  amount_minor: o?.amount_minor ?? null,
  currency: o?.currency ?? null,
  // Only a time is stored as one (#1053): an unreadable stamp is null, never the raw value.
  created_at: isTime(o?.created_at) ? o.created_at : null,
  failed: extra.failed ?? null,
  matched_by: extra.matched_by ?? null,
  error: extra.error ?? null,
});

/** A plan that is not this provider's: nothing is read, nothing is concluded. */
export const invalidPlan = (provider: string): ConnectorCheckRead => ({
  result: "unknown",
  evidence: evidence(provider, "unknown", null, { error: "invalid_plan" }),
});

const second = (v: unknown): number => Math.floor(parseTime(v) / 1000);

/** The statuses of a refund that failed or was called off (Stripe's two, Shopify's two). */
const ENDED_WITHOUT_MONEY: ReadonlySet<string> = new Set([
  "failed",
  "canceled",
  "failure",
  "error",
]);

/**
 * What a read of the parent's refunds proves about THIS action (spec §4a, hard rule 6): the object
 * belongs to the payment or order (the one the agent reported may be of ANOTHER payment: a
 * mismatch), went through, has the amount and currency, and was made after the token was issued.
 * Providers stamp a whole second, so both times are compared by the second and an object stamped in
 * the very second of the token cannot be told from one made just before it: it is `unknown`
 * (`same_second_as_token`), never a pass. Anything else is a mismatch, never a pass; no answer is
 * `unknown`, never a fail. A second refund like it, not provably older than the token, is `ambiguous`,
 * also when the agent names one of the two. That one provider object verifies at
 * most one action per org is enforced where the evidence is stored (`object_id` is its key).
 */
export function judgeRefunds(want: Expected, read: ConnectorRead<Candidate>): ConnectorCheckRead {
  const { provider } = want;
  const unknown = (
    error: string | null,
    o: Candidate | null = null,
    matched_by?: Matched,
  ): ConnectorCheckRead => ({
    result: "unknown",
    evidence: evidence(provider, "unknown", o, {
      ...(error === null ? {} : { error }),
      ...(matched_by === undefined ? {} : { matched_by }),
    }),
  });
  if (read.result === "unavailable") return unknown(read.code);
  if (read.truncated) return unknown("list_truncated");
  const issued = second(read.context.token_issued_at);
  // An unreadable token time proves nothing about when a refund was made (hard rule 6).
  if (!Number.isFinite(issued)) return unknown("invalid_plan");

  const check = (o: Candidate, matched_by: Matched): ConnectorCheckRead => {
    const mismatch = (failed: string): ConnectorCheckRead => ({
      result: "fail",
      evidence: evidence(provider, "mismatch", o, { failed, matched_by }),
    });
    if (o.parent !== want.parent) return mismatch("wrong_parent");
    if (ENDED_WITHOUT_MONEY.has(o.status)) return mismatch("status");
    // On its way, waiting for a step of the customer, or a status that is not known: not settled.
    if (o.status !== want.success) return unknown("pending", o, matched_by);
    if (o.currency !== want.currency) return mismatch("currency");
    if (o.amount_minor !== want.amount_minor) return mismatch("amount");
    const made = second(o.created_at);
    if (!Number.isFinite(made)) return unknown("malformed", o, matched_by);
    if (made < issued) return mismatch("object_older_than_token");
    if (made === issued) return unknown("same_second_as_token", o, matched_by);
    return { result: "pass", evidence: evidence(provider, "pass", o, { matched_by }) };
  };

  /**
   * A refund like the wanted one that has not ended without money and is not provably older than the
   * token. A status that is not known counts: its money may still go back.
   */
  const alike = (o: Candidate): boolean =>
    o.parent === want.parent &&
    !ENDED_WITHOUT_MONEY.has(o.status) &&
    o.currency === want.currency &&
    o.amount_minor === want.amount_minor &&
    !(second(o.created_at) < issued);

  const reported = read.context.reported_object_id;
  if (reported !== null) {
    const o = read.objects.find((x) => x.id === reported);
    // The agent named an id that is not among this payment's or order's refunds: say so.
    if (o === undefined) return unknown("reported_not_in_payment");
    const verdict = check(o, "reported");
    // The same refund a second time: the read shows the money going back twice, so it does not prove
    // that this one refund was made (ADR-032 §3.7). A person looks; the agent's id does not settle it.
    return verdict.result === "pass" && read.objects.some((x) => x.id !== o.id && alike(x))
      ? unknown("ambiguous", o, "reported")
      : verdict;
  }
  // Nothing was reported: only a single refund made after the token that matches can be this one.
  const [found] = read.objects.filter((o) => check(o, "search").result === "pass");
  if (found !== undefined) {
    // Two like it, or one beside it that may still go through or is of a doubtful time: it could be either.
    const only = !read.objects.some((x) => x.id !== found.id && alike(x));
    return only ? check(found, "search") : unknown("ambiguous");
  }
  // None passes: say so when the only thing in the way is a refund of the token's own second.
  const sameSecond = read.objects.some(
    (o) =>
      o.parent === want.parent &&
      o.status === want.success &&
      o.currency === want.currency &&
      o.amount_minor === want.amount_minor &&
      second(o.created_at) === issued,
  );
  return unknown(sameSecond ? "same_second_as_token" : null);
}
