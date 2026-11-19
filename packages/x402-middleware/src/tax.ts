import {
  type FallbackPolicy,
  type FallbackRule,
  type FallbackSituation,
  LEVYRAIL_TAX,
  type Quote,
  type QuoteOutcome,
  type QuoteRequest,
  TAX_PROFILE_HEADER,
  checkPaymentAgainstQuote,
  checkTaxInfoVersion,
  decideFallback,
  findOption,
  levyrailTaxInfoSchema,
  problem,
  quoteInfo,
  quoteMatchesRequest,
  sha256Hex,
  verifyQuote,
  uuidv7,
  DYNAMIC_INFO_FIELDS,
} from "@levyrail/contracts";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import type { ResourceServerExtension } from "@x402/core/types";
import type {
  HTTPRequestContext,
  RouteConfig,
  x402HTTPResourceServer,
  x402ResourceServer,
} from "@x402/core/server";
import type { JSONWebKeySet } from "jose";
import { BUYER_COUNTRY_HEADER, DEFAULT_COUNTRY_HEADER, cleanCountry } from "./event.js";
import { requestStore } from "./store.js";
import type { Logger } from "./reporter.js";

/** One way the seller accepts payment for a route, with its net (or gross) price. */
export interface TaxPaymentOption {
  scheme: string;
  network: `${string}:${string}`;
  /** Token contract (EVM) or mint (Solana), as x402 carries it. */
  asset: string;
  /** CAIP-19 id of the same asset, e.g. `eip155:8453/erc20:0x8335…`. */
  asset_id: string;
  decimals: number;
  /** Recipient address, as x402 carries it. */
  payTo: string;
  /** Seller's price for this option, smallest unit (net unless `priceIncludesTax`). */
  price_atomic: string;
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown>;
}

export interface LevyrailTaxConfig {
  /** `POST /v1/quotes` of Levyrail. */
  quoteEndpoint: string;
  apiKey: string;
  /** Levyrail JWKS (`/.well-known/levyrail-jwks.json`). */
  jwksUrl: string;
  /** Budget for the quote call; default 500 ms. */
  timeoutMs?: number;
  /** What to do without a usable quote. null = always block. */
  fallbackPolicy: FallbackPolicy | null;
  supplyType: string;
  priceIncludesTax: boolean;
  /**
   * Settlement event format sent to Levyrail. Default "cloudevents" (`payment.settled`,
   * Standard Webhooks, needs `tenantId` and a `whsec_` secret); "v1" is the older format.
   */
  eventFormat?: "v1" | "cloudevents";
  /** CloudEvents `tenantid`; required unless eventFormat is "v1". */
  tenantId?: string;
  /** Advertise that a `LEVYRAIL-TAX-PROFILE` header is accepted. Default true. */
  acceptsTaxProfile?: boolean;
  /** JWKS cache lifetime; default 10 minutes. */
  jwksTtlMs?: number;
  /** Seconds a client should wait after a 503; default 30. */
  retryAfterSeconds?: number;
  fetch?: typeof fetch;
  now?: () => Date;
  logger?: Logger;
}

/** What the middleware decided for one request. */
export type TaxState =
  | {
      kind: "quote";
      quote: Quote;
      jws: string;
      taxProfileRef: string | null;
      rejected: string | null;
    }
  | {
      kind: "fallback";
      rule: Extract<FallbackRule, { action: "gross_fallback" }>;
      situation: FallbackSituation;
      policyRef: string;
      rejected: string | null;
    }
  | { kind: "blocked"; situation: FallbackSituation; detail: string };

/** Per-request state kept in AsyncLocalStorage by the framework wrappers. */
export interface RequestState {
  req: unknown;
  /** Set by the framework wrappers: they turn a blocked state into a 503. */
  wrapped: boolean;
  tax?: TaxState;
  options?: readonly TaxPaymentOption[];
}

export const currentRequest = (): RequestState | undefined =>
  requestStore.getStore() as RequestState | undefined;

type JwksCache = { jwks: JSONWebKeySet; until: number } | undefined;

export class LevyrailTax {
  private readonly optionsByPrice = new WeakMap<object, readonly TaxPaymentOption[]>();
  private jwks: JwksCache;
  private readonly risk = new Map<
    string,
    { day: string; count: number; totals: Map<string, bigint> }
  >();
  private readonly fetchFn: typeof fetch;
  readonly now: () => Date;
  private readonly logger: Logger;

  constructor(readonly config: LevyrailTaxConfig) {
    if ((config.eventFormat ?? "cloudevents") === "cloudevents" && (config.tenantId ?? "") === "") {
      throw new RangeError('levyrailTax: tenantId is required (or set eventFormat: "v1")');
    }
    this.fetchFn = config.fetch ?? fetch;
    this.now = config.now ?? (() => new Date());
    this.logger = config.logger ?? {
      warn: (m, e) => {
        console.warn(m, e);
      },
    };
  }

  /** x402 route config for these options: dynamic prices plus the `levyrail-tax` declaration. */
  route(cfg: {
    options: TaxPaymentOption[];
    description?: string;
    mimeType?: string;
    resource?: string;
  }): RouteConfig {
    const accepts = cfg.options.map((o) => {
      const price = (ctx: HTTPRequestContext) => this.price(ctx, cfg.options, o);
      this.optionsByPrice.set(price, cfg.options);
      return {
        scheme: o.scheme,
        network: o.network,
        payTo: o.payTo,
        price,
        ...(o.maxTimeoutSeconds === undefined ? {} : { maxTimeoutSeconds: o.maxTimeoutSeconds }),
        ...(o.extra === undefined ? {} : { extra: o.extra }),
      };
    });
    return {
      accepts,
      ...(cfg.description === undefined ? {} : { description: cfg.description }),
      ...(cfg.mimeType === undefined ? {} : { mimeType: cfg.mimeType }),
      ...(cfg.resource === undefined ? {} : { resource: cfg.resource }),
      extensions: {
        [LEVYRAIL_TAX]: {
          info: { version: "1", accepts_tax_profile: this.config.acceptsTaxProfile ?? true },
          schema: levyrailTaxInfoSchema(),
        },
      },
    };
  }

  private readonly installed = new WeakSet<object>();

  /** Registers the extension on the resource server and the request hook on the HTTP server. */
  install(server: x402ResourceServer, http: x402HTTPResourceServer): void {
    if (!this.installed.has(server)) {
      server.registerExtension(this.extension());
      this.installed.add(server);
    }
    http.onProtectedRequest(async (context, routeConfig) => {
      const accepts = Array.isArray(routeConfig.accepts)
        ? routeConfig.accepts
        : [routeConfig.accepts];
      const options = accepts
        .map((a) => this.optionsByPrice.get(a.price as object))
        .find((o) => o !== undefined);
      if (options === undefined) return undefined;
      const st = currentRequest();
      const tax = await this.prepare(context, options, routeConfig.resource);
      if (st !== undefined) {
        st.tax = tax;
        st.options = options;
      }
      if (tax.kind !== "blocked") return undefined;
      // Only a wrapper that turns this into a 503 may let the request through the SDK.
      return st?.wrapped === true
        ? { grantAccess: true as const }
        : { abort: true as const, reason: "tax_quote_unavailable" };
    });
  }

  /** The 503 problem a wrapper sends for a blocked request. */
  blockedResponse(tax: Extract<TaxState, { kind: "blocked" }>): {
    status: number;
    headers: Record<string, string>;
    body: string;
  } {
    const p = problem("tax_quote_unavailable", { detail: tax.situation });
    return {
      status: p.status,
      headers: {
        "Content-Type": "application/problem+json",
        "Retry-After": String(this.config.retryAfterSeconds ?? 30),
      },
      body: JSON.stringify(p),
    };
  }

  /** `quote_outcome` and option of the current request, for the settlement event. */
  outcome(
    network: string,
    asset: string,
    payTo: string,
  ): {
    outcome: QuoteOutcome;
    quote: Quote | null;
    optionIndex: number | null;
    option: TaxPaymentOption | undefined;
  } {
    const st = currentRequest();
    const option = st?.options?.find(
      (o) =>
        o.network === network && same(network, o.asset, asset) && same(network, o.payTo, payTo),
    );
    const tax = st?.tax;
    if (tax?.kind === "quote") {
      const i = findOption(tax.quote, { network, asset, payTo });
      return { outcome: "bound", quote: tax.quote, optionIndex: i < 0 ? null : i, option };
    }
    if (tax?.kind === "fallback")
      return { outcome: "gross_fallback", quote: null, optionIndex: null, option };
    return { outcome: "not_used", quote: null, optionIndex: null, option };
  }

  /** Counts a settled fallback payment against its daily risk limit. */
  recordFallback(assetId: string, amount: string): void {
    const tax = currentRequest()?.tax;
    if (tax?.kind !== "fallback") return;
    const r = this.riskFor(tax.rule);
    r.count++;
    r.totals.set(assetId, (r.totals.get(assetId) ?? 0n) + BigInt(amount));
  }

  // ---------- price, extension ----------

  private async price(
    ctx: HTTPRequestContext,
    options: readonly TaxPaymentOption[],
    o: TaxPaymentOption,
  ) {
    const st = currentRequest();
    const tax = st?.tax ?? (await this.prepare(ctx, options));
    if (st !== undefined && st.tax === undefined) st.tax = tax;
    if (tax.kind === "blocked") throw new Error(`levyrail-tax: blocked (${tax.situation})`);
    let amount: string | undefined;
    if (tax.kind === "quote") {
      amount = tax.quote.options[findOption(tax.quote, o)]?.payment.amount_atomic;
    } else {
      amount = tax.rule.gross_prices.find(
        (g) =>
          g.network === o.network &&
          g.asset_id === o.asset_id &&
          g.pay_to === `${o.network}:${o.payTo}`,
      )?.amount_atomic;
    }
    if (amount === undefined) throw new Error("levyrail-tax: no price for this option");
    return { asset: o.asset, amount, extra: o.extra ?? {} };
  }

  private extension(): ResourceServerExtension {
    const rejected = () => {
      const tax = currentRequest()?.tax;
      if (tax === undefined) return { abort: true as const, reason: "levyrail_tax_state_missing" };
      if (tax.kind === "blocked") return { abort: true as const, reason: "tax_quote_unavailable" };
      return tax.rejected === null
        ? undefined
        : { abort: true as const, reason: `levyrail_tax_${tax.rejected}` };
    };
    return {
      key: LEVYRAIL_TAX,
      dynamicInfoFields: [...DYNAMIC_INFO_FIELDS],
      enrichPaymentRequiredResponse: (declaration: unknown) => {
        const tax = currentRequest()?.tax;
        const accepts = this.config.acceptsTaxProfile ?? true;
        if (tax?.kind === "quote") {
          return Promise.resolve({
            info: quoteInfo(tax.quote, tax.jws, accepts),
            schema: levyrailTaxInfoSchema(),
          });
        }
        if (tax?.kind === "fallback") {
          return Promise.resolve({
            info: {
              version: "1",
              accepts_tax_profile: accepts,
              tax_profile_applied: false,
              fallback: { reason: tax.situation, policy_ref: tax.policyRef },
            },
            schema: levyrailTaxInfoSchema(),
          });
        }
        return Promise.resolve(declaration);
      },
      enrichSettlementResponse: () => {
        const tax = currentRequest()?.tax;
        if (tax?.kind !== "quote") return Promise.resolve(undefined);
        return Promise.resolve({
          quote_id: tax.quote.quote_id,
          receipt_id: tax.quote.evidence_receipt.receipt_id,
          receipt_url: tax.quote.evidence_receipt.url,
        });
      },
      hooks: {
        onBeforeVerify: () => Promise.resolve(rejected()),
        onBeforeSettle: () => Promise.resolve(rejected()),
      },
    };
  }

  // ---------- deciding ----------

  /** Decides quote / fallback / block for a request. Never calls Levyrail for a valid paid quote. */
  async prepare(
    ctx: HTTPRequestContext,
    options: readonly TaxPaymentOption[],
    resource?: string,
  ): Promise<TaxState> {
    const now = this.now();
    const header = (n: string) => ctx.adapter.getHeader(n);
    const token = header(TAX_PROFILE_HEADER)?.trim() || null;
    const taxProfileRef = token === null ? null : sha256Hex(token);
    let rejected: string | null = null;
    let paidUnderFallback = false;
    if (ctx.paymentHeader !== undefined && ctx.paymentHeader !== "") {
      try {
        const payload = decodePaymentSignatureHeader(ctx.paymentHeader);
        const info = (
          payload.extensions?.[LEVYRAIL_TAX] as { info?: Record<string, unknown> } | undefined
        )?.info;
        if (info === undefined) rejected = "extension_missing";
        else if (!checkTaxInfoVersion(info).ok) {
          this.logger.warn("Levyrail x402: extension_version_unsupported", info.version);
          rejected = "extension_version_unsupported";
        } else if (typeof info.quote === "string") {
          const v = await this.verify(info.quote, now);
          if (v === "jwks_unavailable")
            return { kind: "blocked", situation: "jwks_unavailable", detail: "JWKS unavailable" };
          if (!v.ok) rejected = `quote_${v.reason}`;
          else {
            const check = checkPaymentAgainstQuote(v.quote, payload.accepted, now, taxProfileRef);
            if (check.ok)
              return {
                kind: "quote",
                quote: v.quote,
                jws: info.quote,
                taxProfileRef,
                rejected: null,
              };
            rejected = check.reason;
          }
        } else if (info.fallback !== undefined) paidUnderFallback = true;
        else rejected = "quote_missing";
      } catch {
        rejected = "payment_unreadable";
      }
    }
    const fresh = await this.fetchQuote(ctx, options, resource, token, now);
    if ("quote" in fresh)
      return { kind: "quote", quote: fresh.quote, jws: fresh.jws, taxProfileRef, rejected };
    const evidenceCountry =
      cleanCountry(header(BUYER_COUNTRY_HEADER)) ?? cleanCountry(header(DEFAULT_COUNTRY_HEADER));
    // Without a quote the buyer's status is unknown: a TaxProfile header alone is not proof.
    const decision = decideFallback(this.config.fallbackPolicy, fresh.situation, {
      jurisdiction: evidenceCountry,
      buyer_type: "unknown",
      supply_type: this.config.supplyType,
    });
    if (decision.action === "block")
      return { kind: "blocked", situation: fresh.situation, detail: fresh.detail };
    if (this.overRiskLimit(decision.rule)) {
      return { kind: "blocked", situation: fresh.situation, detail: "fallback risk limit reached" };
    }
    return {
      kind: "fallback",
      rule: decision.rule,
      situation: fresh.situation,
      policyRef: this.config.fallbackPolicy?.policy_ref ?? "",
      rejected: paidUnderFallback ? null : rejected,
    };
  }

  private async fetchQuote(
    ctx: HTTPRequestContext,
    options: readonly TaxPaymentOption[],
    resource: string | undefined,
    token: string | null,
    now: Date,
  ): Promise<{ quote: Quote; jws: string } | { situation: FallbackSituation; detail: string }> {
    const header = (n: string) => ctx.adapter.getHeader(n);
    const request: QuoteRequest = {
      resource: stripQuery(resource ?? ctx.adapter.getUrl()),
      supply_type: this.config.supplyType,
      price_includes_tax: this.config.priceIncludesTax,
      options: options.map((o) => ({
        scheme: o.scheme,
        network: o.network,
        asset_id: o.asset_id,
        decimals: o.decimals,
        pay_to: `${o.network}:${o.payTo}`,
        price_atomic: o.price_atomic,
      })),
      buyer_evidence: {
        ip_country: cleanCountry(header(DEFAULT_COUNTRY_HEADER)),
        declared_country: cleanCountry(header(BUYER_COUNTRY_HEADER)),
      },
      tax_profile_token: token,
      // X-Buyer-Tax-Id is recorded as evidence after settlement; it never shapes a quote.
      declared_tax_id: null,
      requested_at: now.toISOString(),
    };
    let res: Response;
    try {
      res = await this.fetchFn(this.config.quoteEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.config.apiKey}`,
          // One key per quote call: Levyrail answers a retry of the same call identically.
          "Idempotency-Key": `"${uuidv7()}"`,
        },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 500),
      });
    } catch (e) {
      const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      return {
        situation: timeout ? "levyrail_timeout" : "levyrail_unreachable",
        detail: String(e),
      };
    }
    if (!res.ok)
      return {
        situation: res.status >= 500 ? "levyrail_5xx" : "levyrail_unreachable",
        detail: `HTTP ${String(res.status)}`,
      };
    const body = (await res.json().catch(() => null)) as {
      quote?: unknown;
      status?: unknown;
      review_reasons?: unknown;
    } | null;
    if (typeof body?.quote !== "string") {
      // Levyrail answered but could not calculate: its status picks the fallback situation.
      const s = body?.status;
      if (s === "pending_validation" || s === "needs_review" || s === "unsupported") {
        const why = Array.isArray(body?.review_reasons) ? body.review_reasons.join(",") : "";
        return { situation: `quote_${s}`, detail: why };
      }
      return { situation: "levyrail_5xx", detail: "no quote in response" };
    }
    const v = await this.verify(body.quote, now);
    if (v === "jwks_unavailable")
      return { situation: "jwks_unavailable", detail: "JWKS unavailable" };
    if (!v.ok) return { situation: "quote_signature_invalid", detail: v.reason };
    const q = v.quote;
    const mismatch = quoteMatchesRequest(request, q);
    if (mismatch.length > 0 || options.some((o) => findOption(q, o) < 0)) {
      return {
        situation: "quote_signature_invalid",
        detail: `quote does not answer the request: ${mismatch.join("; ")}`,
      };
    }
    if (q.status !== "calculated")
      return { situation: `quote_${q.status}`, detail: q.review_reasons.join(",") };
    return { quote: q, jws: body.quote };
  }

  private async verify(jws: string, now: Date) {
    let jwks = await this.loadJwks(false);
    if (jwks === undefined) return "jwks_unavailable" as const;
    let v = await verifyQuote(jws, jwks, now);
    if (!v.ok && v.reason === "unknown_kid") {
      jwks = await this.loadJwks(true);
      if (jwks === undefined) return "jwks_unavailable" as const;
      v = await verifyQuote(jws, jwks, now);
    }
    return v;
  }

  private async loadJwks(force: boolean): Promise<JSONWebKeySet | undefined> {
    const t = Date.now();
    if (!force && this.jwks !== undefined && this.jwks.until > t) return this.jwks.jwks;
    try {
      const res = await this.fetchFn(this.config.jwksUrl, {
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 500),
      });
      if (!res.ok) throw new Error(`JWKS HTTP ${String(res.status)}`);
      const jwks = (await res.json()) as JSONWebKeySet;
      if (!Array.isArray(jwks.keys)) throw new Error("JWKS without keys");
      this.jwks = { jwks, until: t + (this.config.jwksTtlMs ?? 600_000) };
      return jwks;
    } catch (e) {
      this.logger.warn("Levyrail x402: JWKS fetch failed", e);
      // An unexpired cache is still good; an expired one is not.
      return this.jwks !== undefined && this.jwks.until > t ? this.jwks.jwks : undefined;
    }
  }

  private riskFor(rule: object) {
    const key = JSON.stringify(rule);
    const day = this.now().toISOString().slice(0, 10);
    let r = this.risk.get(key);
    if (r?.day !== day) {
      r = { day, count: 0, totals: new Map() };
      this.risk.set(key, r);
    }
    return r;
  }

  /** In-process counters: with several processes each one has its own limit. */
  private overRiskLimit(rule: Extract<FallbackRule, { action: "gross_fallback" }>): boolean {
    const r = this.riskFor(rule);
    if (r.count >= rule.risk_limit.max_count_per_day) return true;
    return rule.risk_limit.max_total_per_day.some((m) => {
      const next = rule.gross_prices
        .filter((g) => g.asset_id === m.asset_id)
        .reduce((a, g) => (BigInt(g.amount_atomic) > a ? BigInt(g.amount_atomic) : a), 0n);
      return (r.totals.get(m.asset_id) ?? 0n) + next > BigInt(m.amount_atomic);
    });
  }
}

export const levyrailTax = (config: LevyrailTaxConfig): LevyrailTax => new LevyrailTax(config);

const same = (network: string, a: string, b: string) =>
  network.startsWith("eip155:") ? a.toLowerCase() === b.toLowerCase() : a === b;

function stripQuery(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url.split(/[?#]/)[0] ?? url;
  }
}
