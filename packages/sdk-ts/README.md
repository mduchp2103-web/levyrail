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
  `killSwitch.set`) is **never** resent. If no answer arrived, `outcomeUnknown` is `true`: read the
  result, do not repeat the call.
- It waits exactly `Retry-After`; a wait longer than `maxWaitMs` (a daily quota asks for hours) is
  left to you (`error.retryAfterSeconds`).

`tests/contract/vectors/retry.json` lists every case of that rule; this SDK and the Python one pass
all of them.

## Options

`createClient({ apiKey, baseUrl, fetch, maxRetries = 2, maxWaitMs = 10_000, timeoutMs = 30_000 })`.
Test it without the real API: `pnpm exec tsx tests/contract/mock/cli.ts` prints the URL of a mock
that speaks the same routes (keys `lr_test_agent_<8+>` and `lr_test_human_<8+>`).
