# Screen: the delegated parts of a receipt

Status: built (C2). Source: ADR-007 §2.3 (execution token), §2.4 (report), api-spec §4.9
(`ActionReceiptV1.execution.token` and `.report`).

## What the Execution section adds

For a delegated action, after the status line and before the attempts:

- **Permission to execute** (the execution token): when it was issued, when it ends, and one of
  `not used yet` (live), `used once` (redeemed), `expired before it was used`, `revoked before it
was used`. A state the page does not know is printed as the server sent it. The token string
  itself is never in a receipt and never shown.
- **Reported by the customer**: when, the outcome they reported, their own reference
  (`external_action_id`) if they gave one. A **late** report (it came after the token's end time; the server still marks the token `redeemed`, so the line above says `used once`) adds
  "It arrived after the time the permission was valid until, so it did not settle the outcome" (ADR-007 §2.4:
  a late report concludes nothing).

Neither line is a check by Levyrail. The evidence row keeps saying "Self-reported by the customer:
not checked by Levyrail", and the word "verified" is never printed for a delegated report.

A managed action, an older answer and the fake send neither field: nothing is shown (never an
empty "no token" line).

## Tests

`apps/web/test/receipt-delegated.test.tsx`: live token without report, a report with their
reference and never "verified", a late report on a redeemed token, expired and revoked tokens without a report, no fields at all, an unknown
token state. The two-tenant fixture is the one of `receipt.test.tsx` (`twoOrgs`).
