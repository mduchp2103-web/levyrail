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
   (`draft_not_editable`). Amended 3/12/2026 (#237 item 2): when the process has no reader
   configured at all, the answer is `403 execution_mode_not_allowed` naming the delegated mode
   (docs/lev-002/api-spec.md §3), not a retryable 502.
3. **Commit** (own `withOrg`): replay lookup **again** (another request with the same key may have
   committed meanwhile; that is the answer), load the workflow and site **again** and require the
   same `siteId`, `postId` and `credentialRef`/`baseUrl` as at prepare (else the proposal is
   refused as `not_found`, nothing written: the workflow or site changed under the proposer),
   and the kill switch again when the route asks for it (one may have come on during the read),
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

1. **A hanging reader holds no connection and no transaction** (`packages/db/test/propose-split.pg.test.ts`,
   real PostgreSQL): with a reader that never answers, no connection of the database sits
   `idle in transaction` while the proposal is pending (the old shape holds one; a pool of size 1
   is not needed to show it). `apps/api/test/propose-cms-read.test.ts` shows the same through the
   route on PGlite, which has one connection: a reader that needs the database from inside its own
   call waits for ever when the route's transaction is open, and answers at once now.
2. **Tenant B proposes while tenant A's reads hang** (db level, real PostgreSQL): B's proposal is
   made and no connection is held; A's pending ones finish when the site answers. (The route's
   `cms_unavailable` answer for a reader that fails is covered by the existing route tests; a real
   PostgreSQL route test with a small pool is not added: the db-level test shows the connection is
   not held, which is the property.)
3. **Replay never calls the CMS**, also when the first request committed between prepare and commit
   (a reader that blocks until both requests are past prepare: the slower one answers with the
   stored action, one action row).
4. **Changed under the proposer**: the credential reference or the base URL of the site, the post
   of the draft, or the site of the workflow is changed by the owner between read and commit →
   `not_found`, no action row and no event. (The comparison of the site id itself is redundant with
   the base URL, which differs between two sites of an org; it is kept as a plain defence.)
5. **A kill switch turned on during the read** refuses the proposal at the commit
   (`refuseUnderKillSwitch` is checked again in the commit transaction): nothing is written.
6. Every existing propose test (`propose-policy`, `propose-api-key`, `propose-matched-rules`,
   `propose-kill-switch`, `apps/api` actions tests) passes **unchanged**; mutation: committing without
   the re-check of step 3 turns test 4 red.

## 5. Risks and non-goals

- Two transactions are two snapshots: the fingerprint, replay and one-open-per-post checks already
  tolerate a concurrent writer (they are unique constraints plus a replay on conflict); the new
  re-check in step 3 is for the workflow and the site only.
- Not in this change: the daily quota lock of #289 (it will be taken in the commit transaction,
  after the read, which is the point), reader timeouts (unchanged, 10 s), the delegated propose
  route (no CMS read).
- The expiry of the offer is checked against the request's time in the first transaction only: after a read of up to 10 s, an offer can commit just past its `expires_at`, and its events carry the request's time. The window existed before (the read was inside the same transaction); the approval's own expiry check is what binds (review of #602, N1).
