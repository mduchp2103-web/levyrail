# First run: the ten-minute path (LEV-005, BETA_SCOPE §1.4, LEV-006)

Magic link → sample workspace → API key → sample workflow, in under ten minutes. The pieces
exist (`/auth/callback`, `/start`, `/keys`, the action page, the receipt). This spec fixes what the
screens must say along the path, and what a test of the whole path must show. No new API route and
no change of an API meaning: the web only reads what the API answers.

## 1. Landing

After the callback signs a person in, the page opens `/` (the approvals queue), as merged. The
API does not say whether the account is new (`VerifyResponse` has no such field), so the page does
not guess it and does not redirect.

When the queue has loaded, holds no action and has no further page, under the state filter it
opens on (`PENDING`) or `All`, it shows, besides the existing "No actions.", one more paragraph with
a link to `/start`: "New here? Get started: create an agent key and propose a first action." It
asks and points; it does not say that the workspace is new (the queue opens on `PENDING`, so an
empty list may only mean nothing is waiting). It is not shown under any other state filter (an
empty filtered list says nothing about the workspace), while loading, or after a failed load. The
header's "Get started" link stays.

## 2. The path, as one test (`apps/web/test/first-run.test.tsx`)

`App` over a scripted server (a real `ApiClient`, a scripted `fetch`): callback `POST /v1/auth/magic-link/verify`
→ `/` with the hint → `/start` → `POST /v1/api-keys` (the key is on the screen once, with the curl
script, and in no browser storage) → the poll finds the first action (the customer's agent
proposed it; the page itself makes no call for it) → "Review and approve it" → the action page →
Approve sends the decision with the snapshot hash that was shown → the receipt of the same action.

The receipt of a delegated action whose execution the customer reported, with no verification
(`evidence_level: "self_reported"`, verification `NOT_CHECKED`, no results), says:
**"Self-reported by the customer: not checked by Levyrail"**, its Verification section says
`NOT_CHECKED`, and no text on the page says "Verified" (hard rule 6).

Two tenants (hard rule 16): the same screens, for a second user of another org on the same
browser, keep their own clock (the stored start time is per user id) and show nothing of the first
user's key, action or hash; the scripted server answers each session's own data only.
