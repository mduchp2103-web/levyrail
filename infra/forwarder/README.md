# Trusted forwarder (ADR-005 §13 item 2 (b))

The front that the browser talks to for `/v1/*` and `/public/*`. It tells the API which address the
visitor has, so that the per-address limits count visitors and not the web's own proxy. It is one
function, `forward(request, env, upstream)` in `src/forwarder.ts`, in the style of a Cloudflare Worker
and with no platform dependency.

**Nothing is deployed, and it is off by default.** There is no entry point, route or deploy
configuration here. Without both variables below it answers `503` and calls nothing.

| Variable          | Value                                                                                                            |
| ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| `UPSTREAM_ORIGIN` | The API's origin: https, no path                                                                                 |
| `FORWARD_SECRET`  | 32 or more visible ASCII characters, equal to the API's `LEVYRAIL_WEB_FORWARD_SECRET`; a secret, never committed |

- The address comes only from `CF-Connecting-IP`. It must run behind the edge that sets that header
  itself and overwrites a caller's value; anywhere else a caller could choose its address. With no usable
  value it answers `503` and does not forward.
- A caller's own forwarder, client-address and `X-Forwarded-For`-like headers are removed.
- It logs nothing. An API that cannot be reached is `502`, and the call is not sent again.

**Before it is turned on:** `LEVYRAIL_CLIENT_ADDRESS_SOURCE` stays unset on the API until this front is in
place and the check of ADR-005 §13 item 5 (a call with invented headers, through the web and on the
direct host) shows that a caller cannot choose its own address.

**Rotating the secret:** set the new value on both ends, one directly after the other. In between the
values differ, and the API ignores the two headers and counts the proxy chain; calls are still answered,
but visitors share one bucket until both ends match.

## Before an entry point is written

- **Caching and encoding.** The platform's `fetch` may cache or re-encode the exchange. The entry point must pass `cache: "no-store"` on a Worker, or drop `accept-encoding` on Node, and a test must show that a gzip answer, a `304` and a `HEAD` come through unchanged.
- **Methods.** `TRACE` and `CONNECT` answer `405` before a request is built.
- **Paths.** Doubly encoded dots, `%00` and `;` segments stay under `/v1/` or `/public/`; a front that decodes twice must refuse them first.
