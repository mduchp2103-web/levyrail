# Levyrail TypeScript SDK (`@levyrail/sdk`)

Typed calls of the public v1 API ([`docs/api-spec-v1.md`](../../docs/api-spec-v1.md)) with the retry
rule of §1.8. No dependency; the types are generated from
[`apps/api/openapi.json`](../../apps/api/openapi.json) (`pnpm --filter @levyrail/sdk generate`).

```ts
import { createClient, LevyrailError, LevyrailNetworkError } from "@levyrail/sdk";

const client = createClient({ apiKey: process.env.LEVYRAIL_API_KEY! }); // the key decides the tenant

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
  carries an `Idempotency-Key` (made for you, or `{ idempotencyKey }`), the **same** on every attempt,
  so a resend is safe. A quote or a backslash in a key is escaped for you.
- A call that changes state and has no key (`cancel`, `decide`, `resolveUnknown`, `policy.publish`,
  `killSwitch.set`) is **never** resent.
- **No answer is an unknown outcome**, with or without a key: after a network error or a timeout of
  a call that changes state, `outcomeUnknown` is `true`, because the server may have done it. A
  bare gateway error (a 5xx with no problem body from the API) is the same. If the call carried a
  key, the error hands it back as `idempotencyKey`: resend **with that key**
  (`actions.propose(body, { idempotencyKey: e.idempotencyKey })`) and the server answers with what it
  already did, never a second action. A call with no key is settled by reading, not by repeating it.
  The unknown outcome is that of the **call**: if any attempt got no answer, a later attempt that is
  answered with a problem (a rate limit, a refusal) does not make it known. An answer the SDK cannot
  read (a success that is not JSON, one over 1 MiB) is the same: replay with the key, or read.
- It waits exactly `Retry-After` (whole seconds, or an HTTP date); a wait longer than `maxWaitMs` (a
  daily quota asks for hours) is left to you (`error.retryAfterSeconds`). A `Retry-After` it cannot
  read ends the retrying: it never retries sooner than the server meant.
- It never follows a redirect (the API does not redirect; a redirect would carry your key and your
  request somewhere you did not name): `LevyrailError` with code `unexpected_redirect`.
- An id is a UUID: `actions.get("../x")` throws a `TypeError` before anything is sent.
- `actions.listAll` stops with `invalid_response` if the server repeats a cursor or sends an empty one.
- An answer over 1 MiB is not read (`invalid_response`).

`tests/contract/vectors/retry.json` lists every case of that rule, and `retry-after.json` how the
header is read; this SDK and the Python one pass all of them.

## Options

`createClient({ apiKey, baseUrl, fetch, maxRetries = 2, maxWaitMs = 10_000, timeoutMs = 30_000 })`:
`maxRetries` is a whole number from 0 to 10, the two times are numbers of milliseconds up to one
day (`timeoutMs` at least 1); anything else throws a `TypeError`. The API key goes to `baseUrl` with
every request, so `baseUrl` must be `https://` (or `http://` to `localhost`, `127.0.0.1` or `[::1]`,
for a mock) with no user name, query or fragment.
Test it without the real API: `pnpm exec tsx tests/contract/mock/cli.ts` prints the URL of a mock
that speaks the same routes (keys `lr_test_agent_<8+>` and `lr_test_human_<8+>`).
