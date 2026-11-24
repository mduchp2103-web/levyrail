# LEV-003 — Worker, recovery and verifier (spec)

- Status: **Agreed for implementation** (Brief 22 A5). Deviations change this file first.
- Sources: blueprint §3 steps 5–6, §4, §7; ADR-001 §3, §4, §6, §8; ADR-001a; ADR-001b (local
  HTTP sites).
- Builds on LEV-002a (`claim_jobs`, `assert_job_claim`, `finish_job`, `beginDispatch`,
  `jobs_dispatch_end`) and the ports `CmsReader` / `CmsWriter` in `packages/contracts`.
- Owners: Claude — `packages/db/src/jobs/*`, migration `0014_verification`, `apps/worker/**`,
  verifier. Codex — `packages/cms-wordpress/**`, `packages/wordpress-fake/**`, `infra/**`,
  `tests/adversarial/publish-timeout.test.ts`, `tests/adversarial/verifier.test.ts`.

## 1. Worker loop

One process, many tenants. The loop never holds a transaction open across a network call.

```
loop:
  jobs = claimJobs(db, now, LEASE_SECONDS, BATCH)       // no org context; SECURITY DEFINER
  for job in jobs:  withOrg(db, job.orgId, run(job))    // RLS scope = the job's org
  sleep(POLL_MS) if jobs is empty
```

Configuration (environment only): `LEVYRAIL_WORKER_LEASE_SECONDS` (default 60),
`LEVYRAIL_WORKER_POLL_MS` (1000), `LEVYRAIL_WORKER_BATCH` (10),
`LEVYRAIL_CMS_TIMEOUT_MS` (15000). Startup refuses `LEASE_SECONDS * 1000 < 3 * CMS_TIMEOUT_MS`,
so a CMS call ends well before its lease.

### 1.1 Dispatch job

| Step | Transaction                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Events                                                                                                                             |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| D1   | **T1** `beginDispatch` (exists): `assert_job_claim(dispatch)`; re-check authorization, expiry, approval hash, snapshot hash, target, fresh draft read (status, `modified_gmt`, digest). Mismatch → stop (job cancelled by the claimant). Otherwise insert `publish_attempts` row. Commit **before** the CMS call.                                                                                                                                                          | `execution QUEUED → DISPATCHING` (source `dispatch`); or `QUEUED → NOT_STARTED` + `AUTHORIZED → INVALIDATED`/`EXPIRED` with reason |
| D2   | No transaction. `CmsWriter.publishPost(site, { postId, title, content })` with the snapshot's title and content. Exactly one request; no retry in the adapter, the HTTP client or the worker.                                                                                                                                                                                                                                                                              | –                                                                                                                                  |
| D3   | **T2** `recordDispatchOutcome(job, attempt, result, now)` (new, `packages/db/src/jobs/outcome.ts`): `assert_job_claim(dispatch)`; one execution event; `finish_job(dispatch, 'done', token)`; plus a `verify` job (succeeded) or a `reconcile` job (unknown). If the assert fails (lease lost during D2), T2 writes nothing and the worker drops the result: `claim_jobs` has already moved the action to `UNKNOWN` with a reconcile job, which reads the same truth back. | `execution DISPATCHING → SUCCEEDED / FAILED / UNKNOWN` (source `dispatch`), `data` = outcome (§2)                                  |

A crash between D1 and D3 is the lease-expiry case of ADR-001a §3 (attempt exists →
`UNKNOWN` + reconcile). A repeated delivery of the same claim after D1 is skipped and keeps
the job claimed (#59 at 728e043).

### 1.2 Reconcile job (read-only; ADR-001 §6, ADR-001a §3)

| Step | Transaction                                                                                                                                                                                                                     | Events                                                                              |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| R1   | No transaction. `CmsReader.readPost(site, postId)` (`context=edit`). Never `publishPost`: the reconcile path has no `CmsWriter` in scope (the function signature takes only a reader; a test asserts the fake's write counter). | –                                                                                   |
| R2   | **T** `recordReconcile(job, read, now)`: `assert_job_claim(reconcile)`; decide (below); `finish_job(reconcile, 'done')`; on `SUCCEEDED` add a `verify` job.                                                                     | `execution UNKNOWN → SUCCEEDED` or `UNKNOWN → FAILED` (source `reconcile`), or none |

Decision on the read:

| Read result                                                                                     | Outcome                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `status = publish` and `cmsContentHash(title, content)` = hash of the snapshot's title/content  | `UNKNOWN → SUCCEEDED`, reason `reconciled_published`; queue `verify`                                                                                                                                                     |
| `status = draft`, `modified_gmt = draft_version` and digest = `source_draft_digest` (untouched) | `UNKNOWN → FAILED`, reason `not_written`; re-dispatch only by a recorded operator decision                                                                                                                               |
| anything else (published with other content, trashed, other status, edited draft)               | no event; execution stays `UNKNOWN`; job done; receipt shows `manual_check_required`                                                                                                                                     |
| read failed (network, 5xx, timeout, auth)                                                       | no event; job **not** finished: the lease expires and `claim_jobs` claims the same reconcile job again (reads are safe to repeat). After `claims ≥ 5`, finish it `done` and leave `UNKNOWN` with `manual_check_required` |

### 1.3 Verify job (read-only; ADR-001 §8)

| Step | Transaction                                                                                                                                                                      | Events                                                                                                    |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| V1   | No transaction. `rest_readback`: `CmsReader.readPost` with the technical account.                                                                                                | –                                                                                                         |
| V2   | No transaction. `public_url`: anonymous `GET` of `link` from V1 (rules of ADR-001 §8 and ADR-001b).                                                                              | –                                                                                                         |
| V3   | **T** `recordVerification(job, checks, now)`: `assert_job_claim(verify)`; insert one `verification_results` row per check; one verification event; `finish_job(verify, 'done')`. | `verification <current> → VERIFIED / FAILED / UNKNOWN` (source `verifier`), `data` = `{ results: [ids] }` |

`VERIFIED` only if both checks pass and both rows are stored. `FAILED` if either check proves
wrong post, wrong content or not published. Otherwise `UNKNOWN`. A re-verify (operator, later
ticket) queues a new `verify` job; it never touches execution. Verification events are allowed
after `closed_at` (ADR-001 §3).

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

Migration `0014_verification` adds `verification_results` as sketched in ADR-001 §4: `id`,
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
  "error": null, // or "timeout" | "http_error" | "auth" | "malformed"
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
  "error": null, // or "timeout" | "blocked_host" | "blocked_address" | "too_large" | "redirect_limit" | "http_error"
}
```

Result: `pass` when every `checks`/`markers` value is true and `error` is null; `fail` when the
read completed and proves a wrong post, a non-published status, different content or a missing
marker; `unknown` when `error` is not null.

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
ADR-001b. Codex: proxy and CA in `infra/` (`LEV-003 tests` PR); Claude: the startup check and the
allowance in the verifier and the adapter's site guard.

## 5. Tests

### 5.1 Claude

`packages/db/test/` (PGlite + real-Postgres group, two tenants, two sites each):

- `jobs-outcome.test.ts`: each `CmsWriteResult` kind → event, job, next job (§2); T2 with a lost
  lease writes nothing; dispatch job finished together with the outcome only.
- `jobs-reconcile.test.ts`: the four read results of §1.2; a failed read keeps the job and is
  re-claimed; `claims ≥ 5` stops with `manual_check_required`; no path calls a writer.
- `jobs-verify.test.ts`: `VERIFIED` only with two `pass` rows; `FAILED` and `UNKNOWN` cases;
  verification after `closed_at`; rows of tenant A invisible to B.
- `0014` schema: RLS, append-only, same-org trigger, two-tenant visibility.

`apps/worker/test/` (with `packages/wordpress-fake`):

- main flow on two sites of two tenants: one write per action, `SUCCEEDED` + `VERIFIED`;
- worker killed between D1 and D3 (fake clock) → `UNKNOWN`, reconcile, `SUCCEEDED`, verify; the
  fake's write counter stays 1;
- startup refuses a lease shorter than 3 × CMS timeout and refuses
  `LEVYRAIL_DEV_PRIVATE_HOSTS` with `LEVYRAIL_ENV=production|staging`.

### 5.2 Codex

- `tests/adversarial/publish-timeout.test.ts`: fake writes then times out; fake writes then
  resets; worker restart mid-dispatch; duplicate job delivery; slow CMS beyond the lease — in
  all cases the write counter is 1 and execution ends `SUCCEEDED` or stays `UNKNOWN`
  (blueprint §7 "CMS đã publish nhưng timeout hoặc worker khởi động lại").
- `tests/adversarial/verifier.test.ts`: publish OK but public page 404/500; wrong post id in the
  page; content changed after publish; redirect to a host off the allowlist; redirect chain > 3;
  body > 2 MB; DNS answer private/loopback without the dev allowance; re-verify never calls the
  writer (blueprint §7 "Publication response thành công, verifier thấy trang lỗi").
- Smoke in compose: one post published and verified on each of the two sites.

## 6. Not in LEV-003

Budgets and the model gateway (LEV-004), operator routes (re-dispatch after `FAILED`, re-verify,
manual resolution of `UNKNOWN`) — the database rules exist, the HTTP routes come with the
dashboard, the public receipt route (LEV-005), deploy (LEV-005).
