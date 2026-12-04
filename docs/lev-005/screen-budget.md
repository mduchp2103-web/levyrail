# Dashboard: the budget screen (`/budget`)

Ticket: LEV-012 (delegated execution) over api-spec §4.4 (`GET /v1/budget`, status `planned`: the
route is served by C3's A5 PRs; until then the API answers 404 and the screen says "No budget
found"). Owner: C2, `apps/web` (Brief 40). Written with the code (Brief 40: one slice, one PR).

## What it shows

One read of `GET /v1/budget` with the session cookie (scope `actions:read`; a read, so no CSRF
token): currency, period, and four exact amounts: limit, spent (metered so far), held (reserved by
actions in flight, not spent) and available. Amounts are integer micro-unit strings turned into
text by `money.ts` (hard rule 1); nothing passes through a JS `number`. Held and spent are rounded
up and available down by the API, so the page never shows more than is left. Only `available` can
be below zero (overage): the page then says the budget is overdrawn.

## What it never does

- Show a pending cost as zero (hard rule 7): reserved cost stays in the held line until it is
  reported, and a zero is printed as `0.00`, not left out.
- Offer a way to change the limit: the screen is read-only. A change is an operator or a later
  ticket's work, with its own spec.
- Keep a figure of an earlier read while a new one is in flight, or of another workspace: the
  state is reset to "loading" on every read, and a late answer of an earlier read is dropped.
- Guess a currency: with more than one budget the API answers `400 validation_failed`; the screen
  then asks for the currency and reads that budget.

## Tests (`apps/web/test/budget.test.tsx`)

Two workspaces in turn (no figure of the first on the second's screen), amounts beyond 2^53,
blocked with reason, overdrawn, no budget (404), failed read with retry, the currency question,
the request path (`/v1/budget`, `?currency=`) and the route with its navigation link.

## Next slices

The resolution form for an UNKNOWN delegated action on the action page (`POST
/v1/actions/{id}/resolution`: session + CSRF, `approvals:decide`, never "Verified" without
evidence, cost stays pending until an operator settles it). The execution token is minted by the
agent's API key only, and no read endpoint shows its status, so no screen for it exists yet.
