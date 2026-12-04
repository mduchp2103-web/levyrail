# Dashboard: settle an UNKNOWN delegated action

Ticket: LEV-012 over api-spec §4.7 (`POST /v1/actions/{id}/resolution`, ADR-007 §2.4). Owner: C2,
`apps/web` (Brief 40). Written with the code. The route is C3's (A5 PRs); until it is served the
form gets a 404 and says the answer was refused, nothing is recorded.

## What the person sees

On the action page, only when the status and the receipt agree, the execution is `UNKNOWN` and
`execution_mode` is `delegated`: "Settle the unknown outcome". A managed UNKNOWN has no form here
(its manual-check path is unchanged), and a caller without `resolveAction` gets no form.

1. Choose what was found: it did NOT happen (`confirmed_not_written` → FAILED) or it DID happen
   (`confirmed_executed` → SUCCEEDED), and write a note (what was checked, ≤ 1000 characters).
2. A confirmation names the choice again ("self-reported, not verified, cannot be changed to the
   other answer") with the safe button focused; only its Confirm sends the request.

## Rules it keeps

- The answer is the person's word (api-spec §4.7): the page says "self-reported" and never
  "Verified"; the evidence level of the fresh read is `self_reported` and the existing evidence
  label says "not checked by Levyrail" (hard rule 6).
- The cost does not change (hard rule 7): the notice says it stays pending until an operator
  settles it, and the receipt keeps showing it as pending, never 0.
- The note rule of §4.7 is checked before the request (`checkNote`: NFC and LF, well-formed
  Unicode, ≤ 1000 code points, no control character but LF and tab, no bidi override or isolate,
  no tag character, at least one letter, digit, punctuation mark or symbol; fillers count as
  blank). The server checks again and wins.
- Session cookie with CSRF (`api.ts` adds `X-CSRF-Token` on every write); scope `approvals:decide`
  and the action's own org are the server's checks. Another tenant's action id is the generic 404.
- One request per review (the latch of decide and cancel). The same resolution again is the same
  200 (idempotent), so after a lost answer the page re-reads the action and, if it is still
  UNKNOWN, offers the same answer again; the typed note is kept after a refusal or a lost answer.
  `409 not_unknown` (settled the other way, or not UNKNOWN) shows the current state.

## Not here

The operator's cost settlement (`operator_settle_unknown`) has no public route yet; the execution
token has no read endpoint, so no token screen. A managed action's `confirmed_not_written` and its
Receipt text are for a later slice if the founder wants them.

## Tests

`apps/web/test/resolve-unknown.test.tsx` (offered only for delegated UNKNOWN; review disabled
until choice and readable note; both outcomes self-reported and never "verified"; two-step
confirm; one request; refusal and lost answer keep the note; settled the other way; two tenants)
and `budget-currency.test.tsx` (C4's two nits of #761).
