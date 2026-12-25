# @levyrail/x402-middleware

> **Archived: a record of earlier work, not something to install.** This package is not published and
> not open source. No Levyrail endpoint receives its events or answers its tax quotes: those routes
> were archived with the tax part of the API ([`archive/`](../../archive/README.md)). For an agent's
> x402 payments under an approval and a wallet limit, see
> [`docs/integrations/x402.md`](../../docs/integrations/x402.md).

What the code does: it records every **settled** [x402](https://github.com/coinbase/x402) payment on a
server, with location evidence (buyer country, self-declared tax id), and sends it, signed, to the
`endpoint` it is given. It wraps the official x402 middleware for Express, Hono and Next.js; payment handling
itself is unchanged.

Built for x402 protocol **v2** and `@x402/*` **2.31.0**.

- Only successful settlements are recorded (via the SDK's `afterSettle` hook). Failed or
  verify-only payments are not.
- Events are sent in the background. A slow or failing receiving endpoint never delays or breaks the
  response to your customer: failures are logged and retried from a bounded in-memory queue.
- No IP addresses, request bodies or response bodies are recorded: only the request's country, and
  the resource URL without its query string.

## Express

```ts
import express from "express";
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { paymentMiddleware } from "@levyrail/x402-middleware/express";

const server = new x402ResourceServer(
  new HTTPFacilitatorClient({ url: "https://your-facilitator.example" }),
).register("eip155:8453", new ExactEvmScheme());

const app = express();
app.use(
  paymentMiddleware(
    {
      "GET /weather": {
        accepts: {
          scheme: "exact",
          price: "$0.01",
          network: "eip155:8453",
          payTo: "0xYourAddress",
        },
        description: "Weather report",
      },
    },
    server,
    {
      endpoint: "https://your-receiver.example/x402", // your own receiver: Levyrail has none
      secret: process.env.LEVYRAIL_SECRET!, // signing secret, never commit it
      keyId: "key_123", // optional, sent as X-Levyrail-Key-Id
    },
  ),
);
app.get("/weather", (_req, res) => res.json({ temperature: 21 }));
```

The arguments are those of `@x402/express`'s `paymentMiddleware`, with the Levyrail options
third. Hono (`@levyrail/x402-middleware/hono`) and Next.js (`@levyrail/x402-middleware/next`:
`withX402` for route handlers, `paymentProxy` for the proxy) work the same way. For any other
setup, call `attachLevyrail(server, options)` on your `x402ResourceServer`.

## Tax quotes before payment (`levyrailTax`)

**No Levyrail service answers these quotes today:** the API no longer serves `/v1/quotes` or the JWKS
path, and both answer `404`. So, through these wrappers, a request to a `tax.route` gets a 503 unless a
rule of a `fallbackPolicy` applies. The account and the key in the sample below no longer have a use.

With `levyrailTax`, every 402 carries a signed Levyrail tax quote (x402 extension
`levyrail-tax`) and each `accepts[]` amount is the tax-inclusive amount for that option.
The paid request is checked against the quote locally (signature from the cached JWKS,
expiry, amount, asset, `payTo`, TaxProfile) without calling Levyrail again.

```ts
import { levyrailTax } from "@levyrail/x402-middleware";

const tax = levyrailTax({
  quoteEndpoint: "https://api.levyrail.com/v1/quotes",
  apiKey: process.env.LEVYRAIL_API_KEY!,
  jwksUrl: "https://api.levyrail.com/.well-known/levyrail-jwks.json",
  supplyType: "electronic_service",
  priceIncludesTax: false,
  fallbackPolicy: null, // no usable quote → HTTP 503 problem (tax_quote_unavailable)
  tenantId: "org_…", // your Levyrail organization id
});

app.use(
  paymentMiddleware(
    {
      "GET /weather": tax.route({
        options: [
          {
            scheme: "exact",
            network: "eip155:8453",
            asset: "0xUSDC…", // token contract, from the asset registry
            asset_id: "eip155:8453/erc20:0xUSDC…",
            decimals: 6,
            payTo: "0xYourAddress",
            price_atomic: "20000", // net price, smallest unit
            extra: { name: "USD Coin", version: "2" },
          },
        ],
      }),
    },
    server,
    { endpoint: "…", secret: process.env.LEVYRAIL_SECRET!, tax },
  ),
);
```

- Buyers with a Levyrail TaxProfile send `LEVYRAIL-TAX-PROFILE: <token>` on the **first**
  request; a profile that only appears with the payment gets a fresh 402, never a changed
  quote.
- Without a usable quote the default is to block (503 with `Retry-After`). A
  `fallbackPolicy` may instead charge the seller's own approved tax-inclusive price list,
  within a daily risk limit counted per process.
- `X-Buyer-Tax-Id` is recorded as unverified evidence only; it never changes a quote.
- With `levyrailTax`, settlement events are sent as `com.levyrail.payment.settled` CloudEvents
  signed with Standard Webhooks (default `eventFormat: "cloudevents"`): `secret` must be a
  `whsec_` secret and `tenantId` is required. `eventFormat: "v1"` keeps the older format.

## Options

| Option        | Default                | Meaning                                                                             |
| ------------- | ---------------------- | ----------------------------------------------------------------------------------- |
| `secret`      | required               | HMAC-SHA256 signing secret.                                                         |
| `endpoint`    | required unless `send` | URL events are POSTed to.                                                           |
| `keyId`       | none                   | Sent as `X-Levyrail-Key-Id`.                                                        |
| `getCountry`  | `CF-IPCountry` header  | `(req) => "DE"`: request country, ISO 3166-1 alpha-2. Gets the framework's request. |
| `send`        | HTTP POST              | `(delivery, event) => Promise<void>`: replace the sender (tests, your own queue).   |
| `maxQueue`    | 1000                   | Events kept for retry; the oldest is dropped beyond this.                           |
| `maxAttempts` | 8                      | Attempts per event before it is dropped.                                            |
| `retryBaseMs` | 1000                   | First retry delay; doubles up to 5 minutes.                                         |
| `logger`      | `console.warn`         | `{ warn(message, error) }`.                                                         |

Buyers may declare their location and tax id with the optional request headers
`X-Buyer-Country` (ISO 3166-1 alpha-2) and `X-Buyer-Tax-Id`. Both are recorded as declared,
unverified evidence.

## Event and signature

Each event is JSON in the `levyrail.x402.v1` format (see `src/event.ts`): the payment
requirements used (amounts as strings in the token's smallest unit), the paying wallet, the
EVM authorization nonce, the transaction hash from the settlement response, the settlement time
and the location evidence.

Every delivery carries:

- `X-Levyrail-Timestamp`: Unix seconds.
- `X-Levyrail-Signature`: `v1=` + hex HMAC-SHA256 of `<timestamp>.<body>` with your secret.

Receivers must reject a timestamp more than 5 minutes from their clock. Retries are signed anew
with the same body, so the receiver can drop duplicates by body.

## License

Not open source: see [`LICENSING.md`](../../LICENSING.md).
