# ADR-001c — Leaving UNKNOWN, worker transaction phases and development mode

- Status: **Accepted** (amends ADR-001 §3, §6, §8, ADR-001a §3 and ADR-001b; Brief 25, Codex
  review of #72 and #73)
- Date: 2026-11-25
- Ticket: LEV-003 · F-IDs: F02, F04

## 1. An unchanged draft does not prove that nothing was written

- **Context.** ADR-001 §6 and `docs/lev-003/spec.md` (first version) let reconciliation move
  `UNKNOWN → FAILED` (`not_written`) when the read-back shows the untouched draft. A write that
  timed out may still be in flight (held by a proxy, a slow PHP worker, a queue), and land after
  the read. The read proves only "not written **yet**" (Codex, #73).
- **Decision.** From `UNKNOWN` there are exactly two exits:
  1. **Reconciliation proves the publish.** A read-back shows `status = publish` and the
     content hash of the snapshot → `UNKNOWN → SUCCEEDED`, source `reconcile`, reason
     `reconciled_published`, then a `verify` job.
  2. **A recorded operator decision.** A person concludes, from evidence outside Levyrail
     (CMS logs, host access logs, enough elapsed time), that the write never landed:
     `UNKNOWN → FAILED` with `actor_kind = 'user'`, `actor_id` = that user, `source =
'operator'`, reason `confirmed_not_written`, `data` = `{ note, evidence }`. Append-only
     like every event.
- Every other reconciliation result — untouched draft, edited draft, other content, other
  status, failed read — leaves `UNKNOWN` unchanged and appends no execution event.
- Reconciliation repeats read-only with backoff while the outcome is open: the first
  `reconcile` job runs at once, then at most **five** more (`run_after` = 1, 5, 15, 60, 240
  minutes after the previous one); each later job is created when the previous one finishes
  without a conclusion. After the last, no job remains and the action waits for the operator.
  (Wording clarified 2026-11-25; the earlier "at most 5 jobs" contradicted the five delays.)
- **Re-dispatch** after `FAILED` stays as ADR-001 §3: only through a recorded operator
  decision, never automatically, never from `UNKNOWN`. Its route and how it interacts with
  `closed_at` are decided with the operator routes (dashboard ticket); until then the database
  refuses `FAILED → QUEUED`.
- **Database.** Migration `0014` (LEV-003a) changes `apply_action_event`: `UNKNOWN → FAILED`
  requires `actor_kind = 'user'`, a non-null `actor_id`, `source = 'operator'` and reason
  `confirmed_not_written`; `UNKNOWN → SUCCEEDED` requires `source = 'reconcile'`. Migration
  0013 allows both by any source.
- **Receipt.** While execution is `UNKNOWN`, the receipt carries
  `execution.manual_check_required = true` once no `reconcile` job is queued or claimed
  (shown as "cần kiểm tra thủ công"); before that, `reconciliation_pending = true`.
- **Acceptance (LEV-003a).** With `wordpress-fake` holding the first write: reconciliation sees
  the unchanged draft → still `UNKNOWN`, no `FAILED`; the write is released; the next
  reconciliation sees the post → `SUCCEEDED`; the fake's write counter is 1. A reconcile-source
  `UNKNOWN → FAILED` event is refused by the database (real Postgres).

## 2. Worker transaction phases (amends ADR-001 §6)

- No database transaction is open during a network call. `withOrg` opens a transaction, so the
  worker calls `withOrg` once **per phase**, never around a whole job.
- Dispatch:
  1. **Claim** — `claim_jobs` (own transaction, no org context).
  2. **Read** — `CmsReader.readPost` of the draft, outside any transaction.
  3. **T1** — `withOrg`: `assert_job_claim`, lock the action, re-check authorization, expiry,
     approval and snapshot hashes, target, and compare the read of step 2 with
     `draft_version` and `source_draft_digest`; then `QUEUED → DISPATCHING` and the
     `publish_attempts` row. **Commit.** The read was taken before the lock; a draft edited
     after the read and before the write is caught by the verifier (content hash) and does not
     change the attempt rule.
  4. **Write** — `CmsWriter.publishPost`, once, outside any transaction.
  5. **T2** — `withOrg`: `assert_job_claim`, outcome event, `finish_job`, next job. If the claim
     is lost, T2 writes nothing (ADR-001a §3 already moved the action to `UNKNOWN`).
- `beginDispatch` (#59) takes the draft read as an argument instead of calling the reader
  inside its transaction (LEV-003a).
- **Acceptance.** A second connection sees the attempt row before the writer is called.

## 3. Verifier results (amends ADR-001 §8)

- `UNKNOWN`: a check could not decide — timeout, blocked host or address, too large, redirect
  limit, an error status (4xx/5xx) on the public link, a page **without** the identity
  marker, or read-back data too incomplete to compare. A later re-verify may still pass.
- `FAILED`: positive evidence of a wrong result — read-back `status ≠ publish`, read-back
  content hash different from the snapshot, or a public page whose marker identifies
  **another** post id.
- `VERIFIED`: both checks pass and both evidence rows are stored.
- **The title marker** (added 25/12/2026): the title and the page's headings are compared after both
  are brought to one spelling of the forms in which WordPress shows a title (`wptexturize` and
  `capital_P_dangit`: dashes, `…`, `™`, `×`, and one mark for every single or double quote,
  apostrophe and prime, since a site language can swap them). Only this marker is compared so:
  the read-back still compares the exact title and content, and the post id decides which post it is.
- Execution and verification stay independent in every case.
  **Amended by ADR-007 §2.8** (founder decision of 29/11/2026 on issue #193): the axes stay
  independent in that neither changes the other's status, but a verification event is accepted
  only for an action whose execution is `SUCCEEDED`. An action that has not executed has nothing
  to verify and can never read `VERIFIED`, `FAILED` or `UNKNOWN` on the verification axis.

## 4. Development mode (amends ADR-001b)

1. Development mode is on only when `LEVYRAIL_ENV` is exactly `development`. Allowed values:
   `development`, `staging`, `production` (`test` removed, founder requirement of Brief 29-B);
   any other value, an explicit empty string included → API and worker refuse to start.
   Unset → `production`.
2. HTTPS and certificate verification are always on, for CMS and public-URL requests and for
   every redirected request. There is no switch to turn them off: `NODE_TLS_REJECT_UNAUTHORIZED`
   **present** in the environment, whatever its value and in every `LEVYRAIL_ENV` (development
   included), → API, worker and migration job refuse to start (issue #307; code
   `tls_verification_switch`, the message names the variable and never its value). The start-up
   refusal is the rule; the staging check `infra/checks/outbound.ts`, which refuses to run with
   the variable at `0`, is a second line outside the processes.
3. Link-local addresses (169.254.0.0/16, fe80::/10) and the cloud metadata addresses are always
   blocked, also for hosts in `LEVYRAIL_DEV_PRIVATE_HOSTS`. The development allowance covers
   only loopback and private ranges.
4. A development CA (`NODE_EXTRA_CA_CERTS`, or an explicit `ca` given to the adapter) is
   accepted only in development: API and worker refuse to start when either is set and
   `LEVYRAIL_ENV ≠ development`, and the adapter refuses an explicit `ca` outside development.
5. `dev_allowed` evidence is never public (unchanged from ADR-001b §4).
