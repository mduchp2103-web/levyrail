import {
  Quote,
  QuoteRequest,
  type QuoteStatus,
  jcsSha256,
  sha256Hex,
  signQuote,
} from "@levyrail/contracts";
import { type Facts, type TaxDetermination, determineTax } from "@levyrail/core";
import { type Db, recordQuote, saveFactsSnapshot, withOrg } from "@levyrail/db";
import type { z } from "zod";
import { recordDetermination } from "./determination.js";
import { buildFacts, engineInput, factsToJson } from "./facts.js";
import { type OptionMapping, mapOption, quoteHead, reasonCodes } from "./map.js";
import { DestinationElection, FxMethod, QuotePolicy } from "./policy.js";
import type {
  Clock,
  FxSource,
  Ids,
  ObligationSource,
  RulePackSource,
  SettingsSource,
  SigningKey,
  TaxProfileResolver,
  ValuationSource,
} from "./ports.js";

export interface QuoteServiceDeps {
  readonly db: Db;
  readonly rulePacks: RulePackSource;
  readonly settings: SettingsSource;
  readonly fx: FxSource;
  readonly valuation: ValuationSource;
  readonly taxProfiles: TaxProfileResolver;
  readonly obligations: ObligationSource;
  readonly signingKey: SigningKey;
  readonly clock: Clock;
  readonly ids: Ids;
  /** Public base URL of the API, for the evidence receipt link. */
  readonly receiptBaseUrl: string;
}

export type QuoteResult =
  | { status: "calculated"; quote: Quote; jws: string; review_reasons: string[] }
  | {
      status: Exclude<z.infer<typeof QuoteStatus>, "calculated">;
      quote: null;
      jws: null;
      review_reasons: string[];
    };

const TAX_PROFILE_SERVICE_UNAVAILABLE = "TAX_PROFILE_SERVICE_UNAVAILABLE";

const RANK = { unsupported: 3, needs_review: 2, pending_validation: 1 } as const;
type Failure = keyof typeof RANK;

const addDays = (day: string, n: number): string => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * Quote request → engine (per payment option) → signed quote → stored.
 * Anything the engine cannot calculate is returned with its exact status and reasons and no
 * payable amount; the seller's middleware then follows its FallbackPolicy.
 */
export async function createQuote(
  deps: QuoteServiceDeps,
  orgId: string,
  rawRequest: unknown,
): Promise<QuoteResult> {
  const request = QuoteRequest.parse(rawRequest);
  const at = deps.clock.now();
  const fail = (status: Failure, ...reasons: string[]): QuoteResult => ({
    status,
    quote: null,
    jws: null,
    review_reasons: [...new Set(reasons)],
  });

  // 1. The seller.
  const policyRaw = await deps.settings.get(orgId, "quote_policy", null, at);
  if (policyRaw === undefined) return fail("unsupported", "SELLER_QUOTE_POLICY_MISSING");
  const policyParsed = QuotePolicy.safeParse(policyRaw);
  if (!policyParsed.success) return fail("unsupported", "SELLER_QUOTE_POLICY_INVALID");
  const policy = policyParsed.data;
  const home = policy.establishment_country;
  const fxSetting = FxMethod.parse(
    (await deps.settings.get(orgId, "fx_method", home, at)) ?? {
      method: "default",
      elected_from: null,
    },
  );
  const election = DestinationElection.parse(
    (await deps.settings.get(orgId, "eu_b2c_destination_election", home, at)) ?? {
      elected: false,
      from: null,
    },
  );

  // 2. The buyer: a TaxProfile token is only trusted once a service resolves it.
  const token = request.tax_profile_token;
  const profile = token === null ? null : await deps.taxProfiles.resolve(token, at);
  const extraReasons: string[] = [];
  if (profile?.status === "unavailable") extraReasons.push(TAX_PROFILE_SERVICE_UNAVAILABLE);
  if (profile?.status === "invalid") extraReasons.push("TAX_PROFILE_INVALID");

  const ctx = {
    orgId,
    policy,
    request,
    at,
    fxMethod: {
      method: fxSetting.method,
      elected_from: fxSetting.elected_from === null ? null : `${fxSetting.elected_from}T00:00:00Z`,
    },
    election,
    profile,
  };
  const packs = await deps.rulePacks.packsAt(at);
  const obligations = { supplier: await deps.obligations.supplier(orgId, at) };
  const quoteId = deps.ids.quoteId();
  const ref = (hash: string, detId: string) => ({
    determination_id: detId,
    quote_id: quoteId,
    facts_snapshot_hash: hash,
    payment_ref: null,
    supply_id: null,
  });

  // 3. Facts per option; an exchange rate is looked up only if the engine says it is pending.
  const factsList: Facts[] = [];
  for (const o of request.options) {
    const valuation = await deps.valuation.valueAt(o.asset_id, at, "quote");
    let facts = buildFacts(ctx, o, valuation, undefined);
    const first = determineTax(engineInput(facts, ref("pending", "pass-1"), obligations), packs);
    const ts = first.tax_side;
    if (first.status === "calculated" && ts !== null && ts.taxable_base_tax_currency === null) {
      const pack = first.jurisdiction === null ? undefined : packs[first.jurisdiction];
      const rule = pack?.fx.invoice.date_rule.value;
      const source = ctx.fxMethod.method === "ecb_elected" ? "ECB" : pack?.fx.invoice.source.value;
      if (
        (source === "ECB" || source === "NBP") &&
        (rule === "tax_point_day" || rule === "previous_business_day")
      ) {
        const anchor = at.toISOString().slice(0, 10);
        const found = await deps.fx.getLatestRateOnOrBefore({
          source,
          base: ts.valuation_currency,
          quote: ts.tax_currency,
          date: rule === "tax_point_day" ? anchor : addDays(anchor, -1),
          maxDaysBack: rule === "tax_point_day" ? 0 : 7,
        });
        if (found !== null) {
          facts = buildFacts(ctx, o, valuation, [
            {
              from: ts.valuation_currency,
              to: ts.tax_currency,
              rate: found.rate,
              source,
              rate_date: found.rateDate,
              selection: "last_published_before_anchor",
              anchor_date: anchor,
            },
          ]);
        }
      }
    }
    factsList.push(facts);
  }
  const snapshot = {
    schema: "levyrail.facts-snapshot.v1",
    basis: "quote",
    obligations,
    facts: factsList.map(factsToJson),
  };
  const hash = jcsSha256(snapshot);
  await withOrg(deps.db, orgId, (tx) => saveFactsSnapshot(tx, orgId, snapshot));

  // 4. The engine, per option, with the facts that were stored.
  const detId = deps.ids.uuid();
  const dets: TaxDetermination[] = request.options.map((_, i) =>
    determineTax(
      engineInput(factsList[i] as Facts, ref(hash, i === 0 ? detId : deps.ids.uuid()), obligations),
      packs,
    ),
  );
  const bad = dets.filter((d) => d.status !== "calculated");
  if (bad.length > 0) {
    const worst = bad.reduce((a, b) =>
      RANK[b.status as Failure] > RANK[a.status as Failure] ? b : a,
    );
    return fail(worst.status as Failure, ...reasonCodes(bad.flatMap((d) => d.review_reasons)));
  }

  // 5. Map each option; refuse a price that is not a whole number of smallest units.
  const head = quoteHead(dets[0] as TaxDetermination);
  if (head === null) return fail("unsupported", "TAX_TYPE_UNSUPPORTED");
  const mapped: OptionMapping[] = request.options.map((o, i) =>
    mapOption(o, dets[i] as TaxDetermination),
  );
  const refused = mapped.filter((m) => !m.ok);
  if (refused.length > 0) {
    const status = refused.some((m) => m.status === "unsupported")
      ? "unsupported"
      : "pending_validation";
    return fail(status, ...refused.map((m) => m.reason));
  }
  const options = mapped.flatMap((m) => (m.ok ? [m.option] : []));
  const lead = dets[0] as TaxDetermination;
  const sameRate = dets.every(
    (d) =>
      d.mechanism === lead.mechanism &&
      d.jurisdiction === lead.jurisdiction &&
      d.rate !== null &&
      lead.rate !== null &&
      d.rate.num * lead.rate.den === lead.rate.num * d.rate.den,
  );
  if (!sameRate) return fail("needs_review", "OPTIONS_DISAGREE");

  const reasons = [
    ...new Set([
      ...reasonCodes(dets.flatMap((d) => d.review_reasons)),
      ...(options.some((_, i) => dets[i]?.tax_side?.valuation?.provisional === true)
        ? ["PROVISIONAL_VALUATION"]
        : []),
      ...extraReasons,
    ]),
  ];
  const receiptId = `rcpt_${quoteId.slice(3)}`;
  const quote = Quote.parse({
    quote_id: quoteId,
    state: "issued",
    use_policy: policy.use_policy,
    max_uses: policy.max_uses,
    issued_at: at.toISOString(),
    expires_at: new Date(at.getTime() + policy.ttl_seconds * 1000).toISOString(),
    status: "calculated",
    facts_snapshot_hash: hash,
    ...head,
    buyer_status_basis: token === null ? "none" : "tax_profile",
    tax_profile_ref: token === null ? null : sha256Hex(token),
    seller_tax_id: policy.vat_id,
    invoice_policy: policy.invoice_policy,
    evidence_receipt: {
      receipt_id: receiptId,
      url: `${deps.receiptBaseUrl.replace(/\/$/, "")}/v1/receipts/${receiptId}`,
    },
    rule_packs: [...new Set(dets.flatMap((d) => d.rule_packs_read))].map(
      (j) => `${j}@${packs[j]?.meta.version ?? "?"}`,
    ),
    review_reasons: reasons,
    resource: request.resource,
    options,
  });
  const jws = await signQuote(quote, deps.signingKey.privateKey, deps.signingKey.kid);

  // 6. Store: quote with options and lifecycle (created → validated → issued), and the
  //    determination of the first option (`basis: quote`) that the quote points to.
  await withOrg(deps.db, orgId, async (tx) => {
    await recordQuote(tx, orgId, {
      quote,
      jws,
      kid: deps.signingKey.kid,
      quoteDeterminationId: detId,
    });
    await recordDetermination(
      tx,
      orgId,
      dets[0] as TaxDetermination,
      {
        id: detId,
        quoteId,
        computedAt: at,
        rulePacks: quote.rule_packs,
      },
      { reviewReasons: reasons },
    );
  });
  return { status: "calculated", quote, jws, review_reasons: reasons };
}
