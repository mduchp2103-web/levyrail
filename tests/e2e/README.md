# tests/e2e — the customer journey over HTTP

Owner: C4 (CLAUDE.md rule 15; handed back by C6 when it stopped). LEV-018.

One journey, the one a beta customer follows (docs/BETA_SCOPE.md §1): sign-up by magic link →
API key → sample workflow → propose a delegated action → approve → execution token → result
report → independent verification → receipt. Two tenants (A and B) go through it; at every step
B probes A's objects and must get the generic 404 (rule 2).

| File              | What                                                                             |
| ----------------- | -------------------------------------------------------------------------------- |
| `client.ts`       | HTTP client: no redirect is followed, one deadline covers headers and body       |
| `client.test.ts`  | The client against a local server. Runs on every `pnpm test`, needs no stack     |
| `journey.test.ts` | The journey. Runs only when `E2E_BASE_URL` is set; skipped otherwise (and in CI) |

## Running it

The journey talks to a running stack only and imports no product code, so it sees what a
customer's agent sees.

```
E2E_BASE_URL=http://127.0.0.1:<api port> pnpm --filter @levyrail/e2e test
```

`E2E_BASE_URL` must be `https`, or `http` on a loopback host, with no userinfo, query or
fragment.

The sign-in steps read the magic link through `GET /internal/e2e/outbox` (ADR-005 §8 item 1).
The stack runs with `LEVYRAIL_EMAIL_PROVIDER=outbox` and `LEVYRAIL_HUMAN_CHECK=fake`
(development or staging only); the journey gets the route's secret:

```
E2E_BASE_URL=… E2E_OUTBOX_SECRET=<LEVYRAIL_E2E_SECRET of the stack> pnpm --filter @levyrail/e2e test
```

Without `E2E_OUTBOX_SECRET` those steps are skipped with a warning. `E2E_HUMAN_TOKEN` overrides
the fake human-check token (default `fake-human-token`). The secret is never written in this
directory.

The VERIFIED step (step 7) needs a URL that the worker's `http_check` can read and that answers
200: `E2E_VERIFY_URL=https://…`, plus `E2E_VERIFY_TEXT=<text>` to also check that the body
contains it. Without `E2E_VERIFY_URL` that one case is skipped; the UNKNOWN case (an unreadable
target) always runs. The worker must be running, or the verification never leaves `NOT_CHECKED`.

- **Local stack:** `infra/docker-compose.yml`, profile `action-control`, once the API and worker
  images build from the repository (issue #176, C7/C2), or the API started with `tsx` against a
  migrated PostgreSQL 17 (`LEVYRAIL_ENV=staging`, the variables above).
- **Staging:** from 18 Dec (BETA_SCOPE §2); e2e must pass there by 21 Dec.

C4 runs the journey once per session and writes the result in its `docs/progress/` file.

## Rules

- A step whose endpoint does not exist yet is an `it.todo` naming the ADR section that defines
  it. When the endpoint merges, C4 turns it into a real step (PR reviewed by one subagent on another
  model, rule 14).
- Nobody edits a step to make it pass (rule 9). A red step is a bug in the source; its owner
  fixes it.
- No secret in this directory: keys are created by the journey itself through the API.
