# Levyrail TypeScript SDK (`@levyrail/sdk`)

Typed calls of the public v1 API ([`docs/api-spec-v1.md`](../../docs/api-spec-v1.md)) with the retry
rule of §1.8. No runtime dependency (Node 18+ `fetch`); the types are generated from
[`apps/api/openapi.json`](../../apps/api/openapi.json) (`pnpm --filter @levyrail/sdk generate`).
Private workspace package for now: it is not published to npm.

## Quickstart (against the local mock)

```sh
pnpm install
pnpm exec tsx tests/contract/mock/cli.ts      # prints the URL and an agent key and a human key
LEVYRAIL_BASE_URL=<url> LEVYRAIL_API_KEY=<agent key> LEVYRAIL_HUMAN_KEY=<human key> \
  pnpm exec tsx packages/sdk-ts/examples/quickstart.ts
```

[`examples/quickstart.ts`](examples/quickstart.ts) proposes an action, has a person approve it,
takes the execution token, reports the result and reads the receipt. The mock is a strict stand-in
that only answers what the frozen contract allows; it is **not** the API (one org, in memory, no
real policy language). Against a real deployment, point `LEVYRAIL_BASE_URL` at it and use its keys.

```ts
import { createClient, LevyrailError, LevyrailNetworkError } from "@levyrail/sdk";

const client = createClient({ apiKey: process.env.LEVYRAIL_API_KEY!, baseUrl }); // the key decides the tenant

try {
  const action = await client.actions.propose({
    type: "http.request",
    payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "Create order" },
    estimate: { amount_micros: "250000", currency: "USD" }, // a string, never a number
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  });
  console.log(action.policy.decision); // ALLOW, REQUIRE_APPROVAL or DENY
} catch (e) {
  if (e instanceof LevyrailError)
    console.log(e.code, e.retryable, e.remediation); // a problem
  else if (e instanceof LevyrailNetworkError) console.log(e.timedOut, e.outcomeUnknown); // no answer
}
```

## What it resends, and what it never does

- Any `GET` is resent after a network error, a timeout or a problem with `retryable: true`.
- A call that creates (`actions.propose`, `actions.issueExecutionToken`, `actions.reportResult`)
  carries an `Idempotency-Key` (made for you, or `{ idempotencyKey }`), the **same** on every
  attempt, so a resend is safe.
- A call that changes state and has no key (`cancel`, `decide`, `resolveUnknown`, `policy.publish`,
  `killSwitch.set`) is **never** resent.
- **No answer is an unknown outcome**: after a network error or a timeout of a call that changes
  state, `outcomeUnknown` is `true`, because the server may have done it. The same holds for an answer
  that is not the API's own (a gateway's 5xx), a 5xx of the API that does not say "nothing was
  written", and a success the SDK cannot read. If the call carried a key, the error hands it back as
  `idempotencyKey`: resend **with that key** (`actions.propose(body, { idempotencyKey: e.idempotencyKey })`)
  and the server answers with what it already did. A call with no key is settled by reading, not by
  repeating it. If any attempt of a call got no answer, a later answered attempt does not make the
  outcome known.
- A 2xx answer (a 202, an `UNKNOWN` execution) is returned as it is, never turned into an error.
- It waits at least `Retry-After` (seconds or an HTTP date); a longer wait than `maxWaitMs` (a daily
  quota asks for hours) is left to you (`error.retryAfterSeconds`). A `Retry-After` it cannot read ends
  the retrying.
- It never follows a redirect (`LevyrailError`, code `unexpected_redirect`), refuses an id that is not
  a UUID before sending, stops `listAll` at a repeated or empty cursor, and does not read an answer over
  1 MiB.

`tests/contract/vectors/retry.json` lists every case of the retry rule and `retry-after.json` how
the header is read; the Python SDK passes the same vectors.

## Options

`createClient({ apiKey, baseUrl, fetch, maxRetries = 2, maxWaitMs = 10_000, timeoutMs = 30_000 })`:
`maxRetries` is a whole number from 0 to 10, the two times are numbers of milliseconds up to one day
(`timeoutMs` at least 1); anything else throws a `TypeError`. The API key goes to `baseUrl` with every
request, so `baseUrl` must be `https://` (or `http://` to `localhost`, `127.0.0.1` or `[::1]`) with no
user name, query or fragment.

Not here yet: `GET /public/receipts/{public_id}` (issue #666).
