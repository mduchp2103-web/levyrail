# LEV-003 — Worker, recovery and verifier (spec)

- Status: **Agreed for implementation** (Brief 22 A5). Deviations change this file first.
- Sources: blueprint §3 steps 5–6, §4, §7; ADR-001 §3, §4, §6, §8; ADR-001a; ADR-001b (local
  HTTP sites); ADR-001c (exits from UNKNOWN, transaction phases, development mode).
- Builds on LEV-002a (`claim_jobs`, `assert_job_claim`, `finish_job`, `beginDispatch`,
  `jobs_dispatch_end`) and the ports `CmsReader` / `CmsWriter` in `packages/contracts`.
- Owners: Claude — `packages/db/src/jobs/*`, migrations `0014_unknown_exits` (LEV-003a) and `0015_verification`
  (LEV-003b), `apps/worker/**`,
  verifier. Codex — `packages/cms-wordpress/**`, `packages/wordpress-fake/**`, `infra/**`,
  `tests/adversarial/publish-timeout.test.ts`, `tests/adversarial/verifier.test.ts`.

## 1. Worker loop

One process, many tenants. **No database transaction is open during a network call**
(ADR-001c §2). `withOrg` opens a transaction, so the worker calls it once per database phase
(T1, T2, …) and never wraps a whole job in one `withOrg`.

```
loop:
  jobs = claimJobs(db, now, LEASE_SECONDS, BATCH)   // own transaction; no org context
  for job in jobs: run(job)                          // each DB phase: withOrg(db, job.orgId, …)
  sleep(POLL_MS) if jobs is empty
```

Configuration (environment only): `LEVYRAIL_WORKER_LEASE_SECONDS` (default 60),
`LEVYRAIL_WORKER_POLL_MS` (1000), `LEVYRAIL_WORKER_BATCH` (10),
`LEVYRAIL_CMS_TIMEOUT_MS` (15000). The longest single request
is `DEADLINE = max(CMS_TIMEOUT_MS, 10 000)`, the WordPress adapter having its own fixed 10 s.
Startup refuses `LEASE_SECONDS * 1000 < 3 * DEADLINE` and applies the `LEVYRAIL_ENV` checks of
ADR-001c §4. A job of a claimed batch starts only if `2 * DEADLINE + 5 s` of its lease is left;
otherwise it is left untouched (no read, no attempt) and handed out again when the lease ends.
`LEVYRAIL_WORKER_CONCURRENCY` (default 1, at most 16 and below `LEVYRAIL_DB_POOL_MAX`) is how
many orgs' jobs of a claimed batch run at once (L2-3). At 1 the batch runs in claim order, one job
at a time. Above 1 the batch is grouped by org: one org's jobs still run one at a time, in claim
order, so its slow-site accounting stays its own, and every job records its attempt before any
call, as before (hard rule 5).
On SIGTERM the running job finishes, so the stop grace period must be at least the job budget,
`2 * DEADLINE + 5 s` (35 s with the defaults; the container setting is infra's). The remaining-lease
check uses the worker's clock, which `claim_jobs` and `assert_job_claim` also use: workers' clocks
must be synchronised (NTP). Skew cannot cause a second write (the claim token fences it), but it
can turn a deferred job into a lost claim and an UNKNOWN that needs reconciliation.

### 1.1 Dispatch job

| Phase | Database scope                                                                                                                                                                                                                                                                                                                                                                                                            | Events                                                                                                                             |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| D0    | Claim: `claim_jobs` (its own transaction). Returns `job_id`, `org_id`, `action_id`, `claim_token`.                                                                                                                                                                                                                                                                                                                        | –                                                                                                                                  |
| D1    | **No transaction.** Load the target with a short read-only `withOrg` (site ref, post id), then `CmsReader.readPost` of the draft: the **fresh draft read**.                                                                                                                                                                                                                                                               | –                                                                                                                                  |
| D2    | **T1** `withOrg` → `beginDispatch(tx, { job, claimToken, draftRead }, now)`: `assert_job_claim(dispatch)` (locks the job), lock the action, re-check authorization, expiry, approval hash = snapshot hash, recomputed snapshot hash, target, then compare `draftRead` with `draft_version` and `source_draft_digest`. Mismatch → stop. Otherwise `QUEUED → DISPATCHING` and the `publish_attempts` row. **Commit.**       | `execution QUEUED → DISPATCHING` (source `dispatch`); or `QUEUED → NOT_STARTED` + `AUTHORIZED → INVALIDATED`/`EXPIRED` with reason |
| D3    | **No transaction.** `CmsWriter.publishPost(site, { postId, title, content })` with the snapshot's title and content, called only after T1 has committed. Exactly one request; no retry in the adapter, the HTTP client or the worker.                                                                                                                                                                                     | –                                                                                                                                  |
| D4    | **T2** `withOrg` → `recordDispatchOutcome(tx, job, attempt, result, now)` (new, `packages/db/src/jobs/outcome.ts`): `assert_job_claim(dispatch)`; one execution event; `finish_job(dispatch, 'done', token)`; plus a `verify` job (succeeded) or a `reconcile` job (unknown). If the assert fails (lease lost during D3), T2 writes nothing: `claim_jobs` has already moved the action to `UNKNOWN` with a reconcile job. | `execution DISPATCHING → SUCCEEDED / FAILED / UNKNOWN` (source `dispatch`), `data` = outcome (§2)                                  |

- `beginDispatch` of #59 reads the draft inside its transaction; LEV-003a changes it to take
  `draftRead` as an argument (the claim and snapshot checks stay inside T1). The read is taken
  before the lock: an edit between D1 and D3 is not detected at dispatch, but the verifier's
  content hash catches it (§1.3).
- A crash between D2 and D4 is the lease-expiry case of ADR-001a §3 (attempt exists →
  `UNKNOWN` + reconcile). A repeated delivery of the same claim after D2 is skipped and keeps
  the job claimed (#59).

### 1.2 Reconcile job (read-only; ADR-001c §1)

| Phase | Database scope                                                                                                                                                                                            | Events                                                       |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| R1    | **No transaction.** `CmsReader.readPost(site, postId)` (`context=edit`). The reconcile code path has no `CmsWriter` in scope (its function takes only a reader; a test asserts the fake's write counter). | –                                                            |
| R2    | **T** `withOrg` → `recordReconcile(tx, job, read, now)`: `assert_job_claim(reconcile)`; decide (below); `finish_job(reconcile, 'done')`; next job.                                                        | `execution UNKNOWN → SUCCEEDED` (source `reconcile`) or none |

Decision on the read (ADR-001c §1):

| Read result                                                                                    | Outcome                                                                                          |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `status = publish` and `cmsContentHash(title, content)` = hash of the snapshot's title/content | `UNKNOWN → SUCCEEDED`, reason `reconciled_published`; queue `verify`                             |
| untouched draft (`status = draft`, same `modified_gmt` and digest)                             | **no event; stays `UNKNOWN`.** The first write may still land. Next `reconcile` job with backoff |
| anything else (other content, trashed, other status, edited draft)                             | no event; stays `UNKNOWN`; next `reconcile` job with backoff                                     |
| read failed (network, 5xx, timeout, auth)                                                      | no event; stays `UNKNOWN`; next `reconcile` job with backoff                                     |

Backoff: the first `reconcile` job runs at once; at most five more follow, each `run_after` 1, 5,
15, 60 and 240 minutes after the previous one finished (six reads in all). After the last
without a conclusion, no job remains: the receipt shows
`manual_check_required` ("cần kiểm tra thủ công"). `UNKNOWN → FAILED` happens only by a recorded
operator decision (`source = 'operator'`, user actor, reason `confirmed_not_written`); migration
`0014` makes the database refuse it from any other source.

### 1.3 Verify job (read-only; ADR-001 §8, ADR-001c §3)

| Phase | Database scope                                                                                                                                                                            | Events                                                                                                    |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| V1    | **No transaction.** `rest_readback`: `CmsReader.readPost` with the technical account.                                                                                                     | –                                                                                                         |
| V2    | **No transaction.** `public_url`: anonymous `GET` of `link` from V1 (ADR-001 §8, ADR-001c §4).                                                                                            | –                                                                                                         |
| V3    | **T** `withOrg` → `recordVerification(tx, job, checks, now)`: `assert_job_claim(verify)`; one `verification_results` row per check; one verification event; `finish_job(verify, 'done')`. | `verification <current> → VERIFIED / FAILED / UNKNOWN` (source `verifier`), `data` = `{ results: [ids] }` |

- `VERIFIED`: both checks `pass` and both rows stored.
- `FAILED` (positive evidence): read-back `status ≠ publish`, read-back content hash ≠ snapshot,
  or a public page whose marker names **another** post id.
- `UNKNOWN` (could not decide): any check error, an error status on the public link, a page
  **without** the marker, or read-back data too incomplete to compare.
- Execution and verification are independent in every case. A re-verify (operator, later ticket)
  queues a new `verify` job; it never touches execution. Verification events are allowed after
  `closed_at` (ADR-001 §3).

## 2. Adapter outcome → execution

`CmsWriteResult` (packages/contracts/src/cms-ports.ts) → event `DISPATCHING → X` with
`data`:

| `kind`         | `execution_status` | Event `data`                                                  | Next                                |
| -------------- | ------------------ | ------------------------------------------------------------- | ----------------------------------- |
| `succeeded`    | `SUCCEEDED`        | `{ attempt_no, outcome: "succeeded", post_status, link }`     | `verify` job; `closed_at` set       |
| `failed`       | `FAILED`           | `{ attempt_no, outcome: "failed", error_class, http_status }` | none; `closed_at` set               |
| `unknown`      | `UNKNOWN`          | `{ attempt_no, outcome: "unknown", reason }`                  | `reconcile` job (`run_after` = now) |
| adapter throws | `UNKNOWN`          | `{ attempt_no, outcome: "unknown", reason: "adapter_error" }` | `reconcile` job                     |

`succeeded` with a returned post that is not `publish` or whose content hash differs is still
`SUCCEEDED` for execution (the CMS accepted the write); the verifier decides `FAILED`. The
attempt's outcome is the `data.outcome` of this event (`publish_attempts` is append-only, ADR-001
§4); the receipt's `attempts[].outcome` reads it from there. A thrown adapter error is
`unknown`, never `failed`: only the adapter can prove nothing was written.

## 3. `verification_results.evidence`

Migration `0015_verification` (LEV-003b) adds `verification_results` as sketched in ADR-001 §4: `id`,
`org_id`, `action_id` (same-org trigger), `job_id`, `check` (`rest_readback` | `public_url`),
`result` (`pass` | `fail` | `unknown`), `evidence jsonb`, `checked_at`, `recorded_at`; RLS via
`app_org_visible`; append-only; no secrets or bodies in `evidence`.

`rest_readback`:

```jsonc
{
  "fetched_at": "2026-11-24T10:00:03Z",
  "request": { "method": "GET", "path": "/wp-json/wp/v2/posts/42", "context": "edit" },
  "http_status": 200,
  "post_id": "42",
  "status": "publish",
  "modified_gmt": "2026-11-24T10:00:01",
  "content_hash": "<cmsContentHash of the read title/content>",
  "expected_content_hash": "<cmsContentHash of the snapshot title/content>",
  "checks": { "post_id": true, "published": true, "content": true },
  "link": "https://site.example/hello-world/",
  "error": null, // or "read_failed" | "incomplete_readback" (the codes the verifier writes)
}
```

`public_url`:

```jsonc
{
  "fetched_at": "2026-11-24T10:00:04Z",
  "url": "https://site.example/hello-world/",
  "final_url": "https://site.example/hello-world/",
  "redirects": [{ "status": 301, "location": "https://site.example/hello-world/" }],
  "http_status": 200,
  "address_class": "public", // "public" | "dev_allowed" (ADR-001b) — never the IP itself
  "body_bytes": 18234,
  "body_sha256": "<hex>",
  "markers": { "postid_class": true, "title": true },
  "error": null, // or "blocked_host" | "blocked_address" | "redirect_limit" | "timeout" | "too_large" | "http_error" | "transport" | "invalid_url" | "no_link_from_readback"
}
```

These error lists are closed: they are the contract's `REST_READBACK_ERRORS` and
`PUBLIC_URL_ERRORS`. A receipt reports any other stored value as `"unrecognised"` (it never
copies stored text). The receipt reads `address_class` from the
`verification_results.address_class` column, never from the JSON. Stored-only fields, never in a
receipt: `request` and `http_status` of `rest_readback`.

`verification_results.address_class` (`public` | `dev_allowed`) is stored on **every**
`public_url` outcome once a hop's addresses all passed the checks — pass, fail and unknown alike
(e.g. a dev-allowed page answering 404, or a redirect blocked after a dev-allowed hop) — and the
evidence JSON carries the same `address_class`. It is `dev_allowed` if any such hop used the
development allowance (it never goes back to `public`); a refused hop never changes it. It is
**null** when no hop passed the checks: invalid URL, blocked first host, empty DNS answer, first
hop refused or timed out, or no link from the read-back. Null never means "public".

Result per row (ADR-001c §3): `pass` when every `checks`/`markers` value is true and `error` is
null; `fail` only on positive evidence — `status ≠ publish`, content hash ≠ expected, or a
`postid-<n>` marker naming another post (`markers.postid_class = "other"`); `unknown` when
`error` is not null, the public link answers an error status, the marker is missing
(`markers.postid_class = false`) or data is too incomplete to compare. `markers.postid_class` is
`true` (this post), `false` (absent) or `"other"` (another post id).

**In the receipt** (`GET /v1/actions/{id}/receipt`, api-spec §4.1 `verification.results`, LEV-003d):
the rows cited by the latest verification event (`data.results`), ordered by `check` then
`result_id`, each as `{ result_id, check, result, checked_at, evidence }`. `evidence` is never the
stored JSON: it is rebuilt from an **allowlist** per check (`RestReadbackEvidence` /
`PublicUrlEvidence` in `packages/contracts`), each field typed and bounded, URLs reduced to origin
and path (http/https only), error codes only from the verifier's known set per check (else
`"unrecognised"`), `address_class` from the persisted `verification_results.address_class`
column (never the JSON); unknown fields and
malformed values are dropped (Codex review of #128). Stored-only fields (kept in the database,
never in the receipt): `request` and `http_status` of `rest_readback`. CMS strings are checked by
pattern (`post_id` digits, `status` `[a-z0-9_-]`, `modified_gmt` `YYYY-MM-DDTHH:MM:SS`), HTTP
statuses must be 100–599, and a redirect hop whose location is not an http(s) URL is kept with
`location: null`. No verification event yet → `[]`. The public
receipt (LEV-005) keeps its own, narrower field list (api-spec §4.3).

## 4. Local WordPress over HTTP vs `cms_sites.base_url` HTTPS

The compose stack of `infra/` (Codex, #62) serves both sites on `http://localhost:8081/8082`;
`cms_sites_base_url_https` accepts only `https://`, and ADR-001 §8 refuses loopback and private
addresses in the public check.

- **Option A — allow `http://` in the CHECK for loopback and compose service hosts, plus an
  environment flag for the API.** Needs a schema change; the database cannot read environment
  variables, so a production database would accept an `http://localhost` row inserted by any
  path that skips the API. The verifier would still refuse the loopback address.
- **Option B — HTTPS everywhere; a dev-only address allowance.** `infra/` puts a reverse proxy
  with a local development CA in front of both sites (`https://wp-a.localhost:8443`,
  `https://wp-b.localhost:8444`, already described in `infra/README.md`). The worker and API
  trust that CA through `NODE_EXTRA_CA_CERTS`. The verifier and the adapter keep refusing
  private and loopback addresses unless the host is in `LEVYRAIL_DEV_PRIVATE_HOSTS` (exact host
  names), which the process refuses to start with when `LEVYRAIL_ENV=production` or `staging`.

**Decision: B.** No schema change, the HTTPS CHECK stays for every environment, and the only
exception is an exact host list that cannot be set in staging or production. Recorded in
ADR-001b, **amended by ADR-001c §4**: development mode only for `LEVYRAIL_ENV=development` exactly
(unknown values refuse to start, unset = production); HTTPS and certificate checks always on,
also after redirects; link-local always blocked; development CA only in development. Codex:
proxy and CA in `infra/` (#80) and the adapter guard (#77); Claude: the startup check in API
and worker and the verifier.

## 5. Tests

LEV-003 is split: **LEV-003a** = worker dispatch and reconcile, migration `0014_unknown_exits`;
**LEV-003b** = verifier and `0015_verification`.

### 5.1 agentA (Claude)

`packages/db/test/` (PGlite + real-Postgres group, two tenants, two sites each):

- `jobs-outcome.test.ts` (003a): each `CmsWriteResult` kind → event, job, next job (§2); T2 with
  a lost lease writes nothing; the dispatch job ends only together with the outcome.
- `jobs-reconcile.test.ts` (003a): every row of the §1.2 table; an untouched draft keeps
  `UNKNOWN` and schedules the next reconcile; after five, `manual_check_required`; no path calls
  a writer.
- `unknown-exits.pg.test.ts` (003a, migration 0014): `UNKNOWN → FAILED` with source `reconcile`
  or `dispatch`, or without a user actor, is refused; with an operator user and
  `confirmed_not_written` it commits; `UNKNOWN → SUCCEEDED` from a source other than `reconcile`
  is refused.
- `jobs-verify.test.ts` (003b): `VERIFIED` only with two `pass` rows; `FAILED` only on positive
  evidence; missing marker → `UNKNOWN`; verification after `closed_at`; tenant B cannot see A's
  rows. `0015` schema: RLS, append-only, same-org trigger.

`apps/worker/test/` (003a, `packages/wordpress-fake` with two sites, real Postgres):

- write then timeout → `UNKNOWN` → reconcile → `SUCCEEDED`; write counter 1;
- **held write** (Codex, #73): the fake holds the first write; reconcile sees the untouched
  draft → still `UNKNOWN`, no `FAILED`; release the write; the next reconcile sees the post →
  `SUCCEEDED`; write counter 1;
- definite pre-write rejection → `FAILED`; write counter unchanged;
- lease expires while `DISPATCHING` → `UNKNOWN` + reconcile; no second write;
- a second connection sees the `publish_attempts` row before the writer is called;
- startup refuses a lease shorter than 3 × CMS timeout, an unknown `LEVYRAIL_ENV`, and
  `LEVYRAIL_DEV_PRIVATE_HOSTS` or `NODE_EXTRA_CA_CERTS` outside `development`.

### 5.2 agentB (Codex)

- `tests/adversarial/publish-timeout.test.ts`: fake writes then times out; fake writes then
  resets; **fake holds the write past one or more reconciles, then releases it**; worker restart
  mid-dispatch; duplicate job delivery; slow CMS beyond the lease — in all cases the write
  counter is 1, execution ends `SUCCEEDED` or stays `UNKNOWN`, never `FAILED` without an
  operator event (blueprint §7 "CMS đã publish nhưng timeout hoặc worker khởi động lại").
- `tests/adversarial/verifier.test.ts` (003b): publish OK but public page 404/500 (`UNKNOWN`);
  page marker of another post (`FAILED`); page without marker (`UNKNOWN`); content changed after
  publish (`FAILED`); redirect off the allowlist; redirect to `http://`; redirect chain > 3;
  body > 2 MB; private/loopback DNS answer without the dev allowance; link-local answer **with**
  the dev allowance (blocked); re-verify never calls the writer (blueprint §7 "Publication
  response thành công, verifier thấy trang lỗi").
- `packages/cms-wordpress` tests (#77): the adapter refuses an explicit `ca` and dev hosts
  outside `LEVYRAIL_ENV=development`; link-local blocked for a dev host.
- Smoke in compose: one post published and verified on each of the two sites.

## 6. Not in LEV-003

Budgets and the model gateway (LEV-004), operator routes (re-dispatch after `FAILED`, re-verify,
manual resolution of `UNKNOWN`) — the database rules exist, the HTTP routes come with the
dashboard, the public receipt route (LEV-005), deploy (LEV-005).
