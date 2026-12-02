# LEV-008 · #323 — the CMS read of a managed proposal is not made inside a transaction

Status: **proposed** (C1, 2/12/2026; to be read by C4 before code, WORKING_AGREEMENT §4d A1: it
changes the propose path of `packages/db`). Issue #323 (C4's note in the review of #289).
ADRs: ADR-001 §6 (no network inside a transaction), ADR-004 (quota), ADR-008 §2.2 (policy decided
in the propose transaction). Hard rules 2 and 16 (one tenant's slow site must not take another's
capacity).

## 1. Today

`POST /v1/actions` (managed `cms.publish_post`) opens `withOrg` and calls `proposeAction`, which
inside that one transaction (a) looks up a replay, (b) loads the workflow and its site, **(c) calls
`cms.readPost` over HTTPS to the customer's WordPress**, (d) decides the policy, (e) inserts the
action, its snapshot and, for ALLOW or DENY, the first events and the dispatch job. Step (c) holds a
pool connection for as long as the site takes (the reader's own limit is 10 s,
`packages/cms-wordpress/src/https.ts`), and, once #289's daily quota lands, the org's quota row
lock as well. Many proposals to one slow site can empty the pool, which is shared by every tenant.
No data is wrong; capacity and isolation are.

## 2. Decision

Read the CMS **between two short transactions**, never inside one.

1. **Prepare** (own `withOrg`, short): replay lookup (a replay answers at once, no CMS call), the
   kill switch refusal (#574), the expiry checks, and the load of the workflow with its site
   (exact org and agent in the query, as today). Returns the replay, or the facts needed for the
   read: `{ workflowId, siteId, baseUrl, credentialRef, postId }`. Nothing is written.
2. **Read** (no transaction, no connection held): `cms.readPost(site, postId)` with the existing
   `guardedReader`. A failure is `cms_unavailable`, as today; the draft must still be a draft
   (`draft_not_editable`).
3. **Commit** (own `withOrg`): replay lookup **again** (another request with the same key may have
   committed meanwhile; that is the answer), load the workflow and site **again** and require the
   same `siteId`, `postId` and `credentialRef`/`baseUrl` as at prepare (else the proposal is
   refused as `not_found`, nothing written: the workflow or site changed under the proposer),
   then the policy decision, the insert and the events, **exactly as today** (same code, same
   transaction, same `policy_changed` retry). The snapshot and fingerprint are built from the draft
   read in step 2.

`proposeAction(db, cms, principal, input, now)` keeps its signature and behaviour for every
caller that already has one transaction (tests, the worker's fixtures): it is the composition of
the three steps inside the caller's transaction. The route calls the three steps itself, with two
`withOrg` calls and the read between them. No new state, no migration, no API or receipt change.

## 3. What does not change

- The draft version read is the one the snapshot freezes (ADR-006): the window between read and
  commit is the same race as today (the draft can change after the read); the approval's snapshot
  hash and the draft-version check at dispatch are what protect against it, not the transaction.
- One action per post (`actions_one_open_per_post`), idempotency by (org, agent, key), the policy
  decision made once from the version current at commit (and decided again once on `policy_changed`).
- Tenant scope comes from the credential in both transactions; the second one re-checks it.

## 4. Tests (Postgres, two tenants, two sites)

1. **A hanging reader holds no connection.** A pool of size 1: with a reader that never answers,
   a second query on the same pool completes while the proposal is pending (red today: the
   proposal holds the only connection).
2. **Tenant B proposes while tenant A's site hangs** (apps/api on real PostgreSQL, a pool smaller
   than the number of hanging proposals): B's proposal is `201`; A's pending ones end in
   `cms_unavailable` when the reader gives up.
3. **Replay never calls the CMS**, also when the first request committed between prepare and commit
   (a reader that blocks until the other request has committed: the slower one answers `200` with the
   stored action, one action row).
4. **Changed under the proposer**: the workflow's site (or credential reference) is changed by the
   owner between read and commit → `404`, no action row, no event.
5. Every existing propose test (`propose-policy`, `propose-api-key`, `propose-matched-rules`,
   `propose-kill-switch`, `apps/api` actions tests) passes **unchanged**; mutation: committing without
   the re-check of step 3 turns test 4 red.

## 5. Risks and non-goals

- Two transactions are two snapshots: the fingerprint, replay and one-open-per-post checks already
  tolerate a concurrent writer (they are unique constraints plus a replay on conflict); the new
  re-check in step 3 is for the workflow and the site only.
- Not in this change: the daily quota lock of #289 (it will be taken in the commit transaction,
  after the read, which is the point), reader timeouts (unchanged, 10 s), the delegated propose
  route (no CMS read).
