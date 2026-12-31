# Trusted forwarder (ADR-005 §13 item 2 (b))

The front that the browser talks to for `/v1/*`, `/public/*` and the one path
`/.well-known/levyrail-receipt-keys.json`: the paths that the web sends to the API. It tells the API
which address the visitor has, so that the per-address limits count visitors and not the web's own proxy.
`forward(request, env, upstream)` in `src/forwarder.ts` holds the rules and has no platform dependency;
`src/worker.ts` is the Cloudflare Worker around it, and `wrangler.jsonc` its routes and settings.

**Nothing is deployed, and it is off by default.** No workflow deploys it. Without both variables below it
answers `503` and calls nothing. Both are set as secrets of the Worker, so no value is in this repository.

| Variable          | Value                                                                                                            |
| ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| `UPSTREAM_ORIGIN` | The API's origin: https, no path                                                                                 |
| `FORWARD_SECRET`  | 32 or more visible ASCII characters, equal to the API's `LEVYRAIL_WEB_FORWARD_SECRET`; a secret, never committed |

- The address comes only from `CF-Connecting-IP`. It must run behind the edge that sets that header
  itself and overwrites a caller's value; anywhere else a caller could choose its address. With no usable
  value it answers `503` and does not forward.
- A caller's own forwarder, client-address and `X-Forwarded-For`-like headers are removed.
- Only GET, HEAD, POST, PUT, PATCH, DELETE and OPTIONS are forwarded; any other method is `405`. Any other
  path is `404`.
- It logs nothing. An API that cannot be reached is `502`, and the call is not sent again.

**Before it is turned on:** `LEVYRAIL_CLIENT_ADDRESS_SOURCE` stays unset on the API until this front is in
place and the check of ADR-005 §13 item 5 (a call with invented headers, through the web and on the
direct host) shows that a caller cannot choose its own address.

**Rotating the secret:** set the new value on both ends, one directly after the other. In between the
values differ, and the API ignores the two headers and counts the proxy chain; calls are still answered,
but visitors share one bucket until both ends match.

## The Worker

- It is a route on `app.levyrail.com` for the paths that the web rewrites to the API. It never stands
  behind that rewrite: there the edge names the web's proxy, not the visitor.
- Workers Logs, Logpush, `workers.dev` and preview addresses are off.
- `fetch` runs with `cache: "no-store"`. `test/worker.test.ts` runs the Worker on workerd and shows that a
  gzip answer, a `304`, a `HEAD`, a `302` and a 5 MiB body in each direction come through unchanged.
- **Only a deployed Worker can show** that the edge overwrites a caller's `CF-Connecting-IP`, and what a
  client that does not ask for gzip receives.
- Doubly encoded dots, `%00` and `;` segments stay under `/v1/` or `/public/`; a front that decodes twice
  must refuse them first.
