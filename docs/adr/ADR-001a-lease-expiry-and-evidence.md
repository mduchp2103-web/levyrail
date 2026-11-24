# ADR-001a — Lease expiry, claim fencing and approval evidence

- Status: **Accepted** (amends ADR-001 §3, §5, §6 and §13; Brief 21, Codex review of #58/#59)
- Date: 2026-11-24
- Ticket: LEV-002a · F-IDs: F01, F02, F04, F05

## 1. Approval evidence is checked by the database at commit

- **Context.** ADR-001 §5 says the state change, its event and its job commit in one
  transaction, but the state trigger accepted `PENDING → AUTHORIZED` and `→ QUEUED` without
  checking that the approval and the job exist (Codex, #58).
- **Decision.** A deferred constraint trigger on `action_events`
  (`DEFERRABLE INITIALLY DEFERRED`, runs at COMMIT):
  - `authorization → AUTHORIZED` requires an `approvals` row of the same action with
    `decision = 'approve'` and `snapshot_hash` equal to the action's;
  - `execution → QUEUED` requires a `dispatch` job of the action.
    The order of inserts inside the transaction does not matter; nothing commits without the
    evidence.
- **Acceptance.** Inserting either event without its evidence fails at COMMIT (real Postgres).

## 2. Claims are fenced by a token

- Every claim of a job sets a new `jobs.claim_token`. A worker passes `(job_id, claim_token)`
  to everything it does:
  - `assert_job_claim(job, token, kind, now)` locks the job row for the rest of the
    transaction and checks: same kind, status `claimed`, same token, `lease_until > now`.
    While a worker holds that lock, `claim_jobs` cannot take the job (SKIP LOCKED).
  - `finish_job(job, status, token)` ends a claimed job only with its current token.
- `beginDispatch(jobId, claimToken, …)` starts with `assert_job_claim(…, 'dispatch', now)`; any
  mismatch refuses and writes nothing.

## 3. What happens when a dispatch lease expires

Handled inside `claim_jobs`, in the same transaction as the new claim:

| Situation at expiry                              | Meaning                                                                          | Result                                                                                                                                                                                                                                                                        |
| ------------------------------------------------ | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No `publish_attempts` row for the action         | Nothing was sent: the attempt is always written before the CMS call (ADR-001 §6) | The same dispatch job is claimed again with a new token. The action stays `QUEUED`.                                                                                                                                                                                           |
| An attempt exists and execution is `DISPATCHING` | The CMS may have received the write                                              | The dispatch job is cancelled, a read-only `reconcile` job is created and claimed, and execution goes `DISPATCHING → UNKNOWN` with reason `lease_expired`. From `UNKNOWN` only `SUCCEEDED` or `FAILED` (by reconciliation) are reachable; no path leads to a second dispatch. |

This replaces ADR-001 §6 "a dispatch job whose lease expires is converted into a reconcile
job", which also converted jobs that had sent nothing and left execution unchanged.

- **Acceptance.** With a fake clock and real Postgres: a worker holding the old token cannot
  assert the claim or finish the job after the re-claim; the no-attempt case stays `QUEUED`;
  the attempt case ends in `UNKNOWN` with `lease_expired` and a `reconcile` job.

## 4. Source draft digest

`modified_gmt` has one-second precision, so a same-second edit keeps it unchanged (Codex, #59).
`actions.source_draft_digest` stores `cmsContentHash(title, content)` of the draft as read at
proposal time (NFC/LF, `packages/contracts`). The dispatch check re-reads the draft and compares
**both** `modified_gmt` and the digest; either difference → `INVALIDATED` with reason
`draft_changed`.

## 5. Test files (update to ADR-001 §13)

LEV-002 adds `tests/adversarial/action-transaction.test.ts` (rollback and evidence at commit,
blueprint §7 S7-11) and `tests/adversarial/cancel-race.test.ts` (cancel versus dispatch claim),
next to `approval-binding`, `idempotency` and `tenant-isolation`.
