// A fake Levyrail quote service (POST /v1/quotes + JWKS), offline. Quotes are real signed
// contracts quotes; the tax numbers are illustrative (PL 23 %, made-up FX), not law.
import {
  type Quote,
  type QuoteRequest,
  encodeExact,
  sha256Hex,
  signQuote,
  uuidv7,
} from "@levyrail/contracts";
import { type CryptoKey, type JSONWebKeySet, exportJWK, generateKeyPair } from "jose";

export const QUOTE_URL = "https://levyrail.test/v1/quotes";
export const JWKS_URL = "https://levyrail.test/.well-known/levyrail-jwks.json";

export interface FakeMode {
  status: Quote["status"];
  delayMs: number;
  http: number;
  /** Corrupt the signature of quotes Levyrail returns. */
  tamper: boolean;
  jwksDown: boolean;
  expiresInSeconds: number;
  unreachable: boolean;
}

const FX = { num: 36512n, den: 10000n }; // PLN per USD, illustrative

export class FakeLevyrail {
  mode: FakeMode = {
    status: "calculated",
    delayMs: 0,
    http: 200,
    tamper: false,
    jwksDown: false,
    expiresInSeconds: 300,
    unreachable: false,
  };
  quoteCalls = 0;
  requests: QuoteRequest[] = [];
  now: () => Date = () => new Date();
  private keys!: { privateKey: CryptoKey; jwks: JSONWebKeySet };

  static async create(): Promise<FakeLevyrail> {
    const f = new FakeLevyrail();
    const { publicKey, privateKey } = await generateKeyPair("Ed25519", { extractable: true });
    f.keys = {
      privateKey,
      jwks: { keys: [{ ...(await exportJWK(publicKey)), kid: "test-1", alg: "Ed25519" }] },
    };
    return f;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === JWKS_URL) {
      if (this.mode.jwksDown) throw new TypeError("fetch failed");
      return Response.json(this.keys.jwks);
    }
    if (url !== QUOTE_URL) return new Response("not found", { status: 404 });
    this.quoteCalls++;
    if (this.mode.unreachable) throw new TypeError("fetch failed");
    await wait(this.mode.delayMs, init?.signal ?? undefined);
    if (this.mode.http !== 200) return new Response("upstream error", { status: this.mode.http });
    const req = JSON.parse(init?.body as string) as QuoteRequest;
    this.requests.push(req);
    let jws = await signQuote(this.quote(req), this.keys.privateKey, "test-1");
    if (this.mode.tamper) jws = `${jws.slice(0, -4)}${jws.endsWith("AAAA") ? "BBBB" : "AAAA"}`;
    return Response.json({ quote: jws });
  };

  /** A valid quote: B2C 23 % on top of the net price, or reverse charge with a TaxProfile. */
  quote(req: QuoteRequest): Quote {
    const now = this.now();
    const rc = req.tax_profile_token !== null;
    const options = req.options.map((o) => {
      const scale = 10n ** BigInt(o.decimals);
      const net = BigInt(o.price_atomic);
      const tax = rc ? 0n : (net * 23n) / 100n;
      const paid = net + tax;
      const base = { num: net * FX.num, den: scale * FX.den };
      return {
        scheme: o.scheme,
        network: o.network,
        pay_to: o.pay_to,
        payment: {
          asset_id: o.asset_id,
          amount_atomic: paid.toString(),
          decimals: o.decimals,
          display: encodeExact({ num: paid, den: scale }),
        },
        price_split: {
          net: encodeExact({ num: net, den: scale }),
          tax: encodeExact({ num: tax, den: scale }),
        },
        tax: {
          tax_currency: "PLN",
          taxable_base: encodeExact(base),
          tax_amount: rc ? "0" : encodeExact({ num: base.num * 23n, den: base.den * 100n }),
          rate: rc ? "0" : "0.23",
          fx: {
            rate: encodeExact(FX),
            source: "NBP table A",
            rate_date: "2027-03-03",
            method: "previous_business_day",
            anchor: "PL VAT Act art. 31a",
          },
          valuation: {
            method: "peg",
            rate: "1",
            source: "issuer",
            as_of: now.toISOString(),
            peg: "USD",
            depeg: false,
          },
          rounding_policy_id: "PL-VAT-invoice-2dp",
        },
      };
    });
    const id = `qt_${uuidv7()}`;
    return {
      quote_id: id,
      state: "issued",
      use_policy: "single_use",
      max_uses: null,
      issued_at: now.toISOString(),
      expires_at: new Date(now.getTime() + this.mode.expiresInSeconds * 1000).toISOString(),
      status: this.mode.status,
      facts_snapshot_hash: "a".repeat(64),
      jurisdiction: "PL",
      tax_type: "vat",
      mechanism: rc ? "reverse_charge" : "standard",
      vat_category: rc ? "AE" : "S",
      exemption_reason_code: rc ? "VATEX-EU-AE" : null,
      liability_role: rc ? "reverse_charge_buyer" : "seller",
      buyer_status_basis: rc ? "tax_profile" : "none",
      tax_profile_ref:
        rc && req.tax_profile_token !== null ? sha256Hex(req.tax_profile_token) : null,
      seller_tax_id: "PL5260001246",
      invoice_policy: "periodic_summary",
      evidence_receipt: { receipt_id: `rcpt_${id.slice(3)}`, url: `https://levyrail.test/r/${id}` },
      rule_packs: ["PL@test"],
      review_reasons: this.mode.status === "calculated" ? [] : ["TEST_REASON"],
      resource: req.resource,
      options,
    };
  }
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(signal.reason as Error);
    });
  });
}
