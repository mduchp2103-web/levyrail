# Review checklist (R1, docs/WORKING_AGREEMENT.md §4a)

The author answers every item before "CHỜ REVIEW": ✅, or N/A with a reason. The reviewer, the
independent subagent and Codex review against the same list. Every item is a yes/no question; "no" is a
finding. Items grow from `docs/escapes.md`.

## 0. Before asking for review (Brief 34c)

- [ ] Did `pnpm lint && pnpm typecheck && pnpm test` pass locally, with the result in the PR
      description?
- [ ] Is the PR out of draft only now that it is ready (draft while fixing)?
- [ ] Is it under ~400 hand-written lines, or does the description say why it cannot be split?
- [ ] Is the `core` label set if the diff touches migrations or schema, `packages/db`, the worker,
      the verifier, budget or money, the model gateway, auth or tenant scope in `apps/api`, or any
      external call (a migration is always `core`)?
- [ ] For `core`: does the "Self-review" line name an independent subagent on a model different
      from the author's?
- [ ] Is the reviewer on a model different from the author's (C4 for `core`; for other code PRs
      the session that commented "[Cn] nhận review #<PR>"; C1 for C4's PRs)?

- [ ] Is every public text of the PR (description, comments, commits, docs) neutral English, with
      no person's name, no "needs <person> approval", no decision list addressed to a person and no
      Vietnamese summary? Those go to the private ops tracker (CLAUDE.md rule 13).
- [ ] Before a merge (a carry included), did you read every comment posted at the merged head
      after the gate? An open finding there (a hold, or an independent pass's should-fix) blocks
      the merge (escape of #1536).

## 1. Tenant

- [ ] Does tenant scope (org, agent) come only from the key/credential, never from the body?
- [ ] Does every SQL statement filter by the right org (and the right agent where ownership
      matters)?
- [ ] Does every new table have RLS and a same-tenant trigger for each parent reference?
- [ ] Do the tests use two tenants and two sites, including a cross-tenant attempt?
- [ ] Are all "not yours / does not exist" answers the same generic 404, byte for byte?
- [ ] Does every new read behind a report, a total or a list apply the same filters as the reads
      next to it (org, sandbox, window), with a test that seeds a sandbox row that must not appear
      (escape of #1550, docs/escapes/2026-12-17-1550-report-x402-sandbox.md)?
- [ ] Does every `SECURITY DEFINER` function pin `search_path` with `pg_temp` **last** and name
      its tables with their schema? Is it tried with a temporary table or view of the same name
      created by the runtime role (escape of 29/11/2026, issue #208)?

## 2. Transactions

- [ ] Do a state change, its event and its job/outbox row commit in one transaction?
- [ ] Is no transaction open while the network is called?
- [ ] Is the attempt committed before the external call is made?
- [ ] Is idempotency checked before the business rules?
- [ ] Does every later refusal that a concurrent call with the same key can cause (a live-row, uniqueness or "already exists" check) replay the key again before refusing, as the insert-error path does, with a deterministic test that commits the winner in between? (escape 2026-12-18, #1764)

## 3. External calls

- [ ] Is a mutating call never resent automatically?
- [ ] Does an uncertain outcome end as UNKNOWN (never a guessed success or failure)?
- [ ] Does every network call have a bounded timeout?
- [ ] Is every lease at least as long as the real deadlines of the adapters it covers?
- [ ] Does every write by the worker go through a live claim token?

## 4. Evidence

- [ ] Is VERIFIED set only with stored evidence from an independent read?
- [ ] Does missing or inconclusive evidence end as UNKNOWN?
- [ ] Can a status axis that depends on another (verification on execution, evidence level on
      both) change only when the axis it depends on allows it? Test it on an action that never
      executed (escape of 29/11/2026, issue #193).
- [ ] Is every development exception (private host, dev CA) marked in the evidence and refused
      outside development?

## 5. Money

- [ ] Are all amounts bigint micro-units through `packages/money`, with no `number` arithmetic?
- [ ] Is a cost cap rounded up, and only there?
- [ ] Is a pending cost never shown or stored as 0?
- [ ] Is usage recorded once per provider request id?

## 6. Input

- [ ] Is input normalised with the contracts functions, and are length limits applied after
      normalisation?
- [ ] Is every body read with a size limit?
- [ ] Are URLs sanitised before they are stored (no userinfo, query or fragment in evidence)?
- [ ] Are private, loopback, link-local and metadata addresses blocked (SSRF)?
- [ ] Is a bound on a list's length checked on the input's own `length` before any copy, map or
      iteration of it (`Array.from`, spread, `map`), so a sparse or huge input is refused without
      work proportional to its length (escape of #1536,
      docs/escapes/2026-12-18-1536-template-hosts-copy-before-bound.md)?

## 7. Secrets and configuration

- [ ] Do secrets and configuration come only from environment variables (`credential_ref` for
      site secrets)?
- [ ] Is no secret ever logged or put in an error or a stored row?
- [ ] Can a free-form field that is stored or hashed (a URL and its query, a note, a summary)
      carry a secret? If so, is it refused, or kept out of append-only rows (escape of 30/11/2026,
      issue #298)?
- [ ] Are error codes fixed strings (no provider or exception text copied)?
- [ ] Is `LEVYRAIL_ENV` matched exactly (development, staging, production)?
- [ ] Do the PR description, the review comments and every linked issue name a security finding
      only by its ID, severity and owner, with no attack, payload or exploit path? The details go
      through the founder's private channel, never a public issue or PR (founder via the
      coordinator, #278 7682139003 item 2, 14/12/2026).
- [ ] Was a red test for an unfixed security finding kept off every pushed branch until its fix?
      The repository is public, so a branch is public too (C4's addition to the decision above).
      The test lands in the fix PR: its first commit adds the test alone, so CI or a local run on
      that commit shows it red, and the next commit fixes it (the red-before rule of section 9).
      Its commit messages and file header carry the ID only.
- [ ] Does the diff touch `.github/**` or `infra/ci/**`? The CI of a PR runs the PR's own
      workflow and scope script, so a change there can shrink or skip its own checks: read every
      such line, and check that a push to `main` still runs the full suite once per commit (a
      shared concurrency group cancels pending runs; review of #463, 1/12/2026).
- [ ] Does every fallback of a CI step (an error branch, a "could not be read" path) run at least
      what the normal path runs, with the services it needs (PostgreSQL, the test shards)? A fallback
      that runs less is a skipped check (escape 2026-12-25-2468).
- [ ] Does a `buildCommand`, `startCommand` or `dockerCommand` in `render.yaml` modify the image
      itself (global binaries or anything under `/usr`), for example `corepack enable` or
      `npm i -g`? Prefer one that does not, such as `corepack pnpm …`. A command that has never run
      on Render is named in the PR as unverified and is run once on staging before a deploy night
      (escape 2026-12-10-1164).

## 8. Schema and API

- [ ] Is the migration additive and numbered after the latest one on `main`?
- [ ] After migrating, is every migration file of the build recorded in
      `drizzle.__drizzle_migrations`, so a diverged history fails instead of being skipped
      silently (escape of 30/11/2026, issue #285)?
- [ ] Does every change of API, schema or receipt meaning have an ADR first?
- [ ] For a PR that implements an ADR, is that ADR's status on `main` **Accepted** (open the file;
      matching its text is not enough)? A Proposed ADR holds the merge (escape of 18/12/2026, #1691).
- [ ] Does the OpenAPI document match the routes?
- [ ] Does every new or changed session route have a test that the session's limit refuses the
      call past it (`429`), and, where it takes a lock, that a lock timeout answers
      `503 service_unavailable`, as CSRF is tested? A limit or busy answer left to each route is
      missed on the next route (escape 2026-12-26-2480, audit A4-1 and A14-2).
- [ ] Does every SQL or PL/pgSQL guard that refuses on a condition that can be NULL use
      `IS NOT TRUE` (or a `coalesce(…, false)`), never `NOT f(…)`? A definer function that checks the
      tenant also has a test called with no session org, which is refused (escape of 23/12/2026, `app_org_visible`)?
- [ ] Does a change to erasure or retention, or to a function that writes personal data
      (sign-up, invite, OAuth), list every row and column derived from the person's address or
      name (parent orgs and generated names included), with an erasure test that none of them
      still holds it (escape of 11/12/2026, #1297)?

## 9. Tests

- [ ] Does every fix have a test that was red before and green after?
- [ ] Is no existing test changed without the founder's or the reviewer's written approval (rule 9)?
- [ ] Do concurrency tests run on real PostgreSQL?
- [ ] Is a fake clock used instead of fixed sleeps?
- [ ] After any merge or `package.json` change, did `pnpm install --frozen-lockfile` pass, with
      its exit code read (not hidden), before the push?

- [ ] Is a stored field that a route or job must fill tested through that route or job, with the
      stored value read back (pattern 28)? A test that sets it through the db function does not
      count, and every production caller of a new db-write parameter passes it.

- [ ] Does a change that enqueues a new job kind from an existing event or trigger list every
      test that reads jobs by action or org with no `kind` filter or fixed order, and narrow each
      one in the same PR (`docs/escapes/2026-12-15-1389-job-read-without-kind.md`)?

- [ ] In every trigger or check condition with a part that can be NULL, is the whole condition
      NULL-safe (`IS NOT TRUE` / `IS TRUE`), and is each tenant reference tested with a peer tenant
      that has no parent org?

- [ ] Does a new or renamed MCP tool (`packages/mcp-server`) update every pin in the same PR? The
      nine pins listed in `docs/escapes/2026-12-10-mcp-status-list-pinned-tool-lists.md` (the seven
      exact tool lists and the two landing tests `infra/test/landing-content.test.ts` and
      `infra/test/landing.test.ts`), plus a tenth found 10/12: the tool count of `docs.html` in
      `infra/test/landing-scope-audit.test.ts`, and an eleventh found the same day:
      `examples/examples.test.js`, which the `check` job runs (#2014; the Python examples are still run by hand). Test edits go in one
      commit of their own under a rule-9 OK, and landing-page edits need the page owner's OK.
      `tools.json`, which `packages/mcp-server/test/tools-json.test.ts` compares with the server,
      changes with it, and `tools.py` dispatches the new tool. This is the second time, after
      `docs/escapes/2026-12-07-mcp-report-result-pinned-tool-lists.md`.
- [ ] Does a test that asserts on work a database function schedules from the calendar (midnight,
      day, month, window) pin its clock, or read the database clock and derive the expectation,
      and was it run with the clock at each edge of the window (escape of #1619,
      docs/escapes/2026-12-18-1619-anchor-pass-midnight-window.md)?
- [ ] Does a test that reads cluster-wide state (`pg_roles`, memberships, grants, databases) read
      only what its claim means (direct grants, not inherited privilege; roles it created), and was
      it run together with the db suite, not only on its own (escape of #1438,
      docs/escapes/2026-12-18-1438-privileges-inherited-grant-race.md)?
- [ ] Does a boundary test built from the wall clock keep at least one whole unit of its coarsest
      format (a second for an HTTP date) between its value and the bound, or pin the clock (escape
      of 18/12/2026, #1698)?
- [ ] For a new function or writer that another step must call, is there a production caller (in
      the diff or on `main`), and a test that reaches it through that caller rather than calling it
      directly (escape of 18/12/2026, LEV-021 mismatch writer)?
- [ ] Does a script or test that reads a table of the repo's own tooling (for example the drizzle
      journal) run at least once against the repo's real data of that table, not only against a
      hand-made fixture, and does that run happen in CI rather than being skipped (escape of
      30/11/2026, #309)?
- [ ] Does a new signer, signing queue or signing claim apply every refusal of 0117 and the other
      signers, including those applied where their work is created (sandbox, not finished, erased
      org, unusable key), each with a red-first test, or does its ADR say why one does not apply
      (pattern 30)?
- [ ] Does every step of a claimed job that reads or writes under its claim handle the claim being
      gone (for signer and anchor claims, `55P03`) as the write step does, with a deterministic test
      that makes the claim gone (ended, or its lease lapsed) before that step (escape of
      25/12/2026, #2358, #2398)?

## 10. Known bug patterns

- [ ] Has every pattern in `docs/escapes/mau-*.md` ("Mẫu lỗi đã bắt trong review") been checked
      against this diff?
- [ ] Before reporting a PR as "waiting", has every review comment on it been read — any comment
      containing `[blocking]`, `[should-fix]` or `No blocking findings at`, whatever its title —
      and its SHA compared with the current head (both agents post as one GitHub account)?
- [ ] Is CI green on the exact head before "CHỜ REVIEW" is written?
