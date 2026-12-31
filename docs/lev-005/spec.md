# LEV-005 — Live demo: deploy, public WordPress site, minimal dashboard (spec)

- Status: draft for review (Brief 33-A A5; docs only, rule 8: agreed before code)
- Sources: ADR-003 (hosting), ADR-002 (dashboard stack), ADR-001b/001c (development
  allowances), `docs/lev-005/dashboard-screens.md`, `docs/lev-005/demo-runbook.md`,
  `docs/lev-002/api-spec.md` §4.3 (public receipt allowlist), blueprint §8 (release conditions)
- Not in this spec: sign-up, memberships and invitations (LEV-006), the encrypted credential
  store (LEV-007), quotas (LEV-008).

## 1. Deploy on Render (ADR-003)

### 1.1 Services

| Service    | Render type                    | Plan / size               | Start command                   | Port |
| ---------- | ------------------------------ | ------------------------- | ------------------------------- | ---- |
| `api`      | web service                    | Starter (0.5 CPU, 512 MB) | `node apps/api/dist/main.js`    | 8080 |
| `worker`   | background worker              | Starter                   | `node apps/worker/dist/main.js` | none |
| `web`      | static site (built `apps/web`) | free static               | — (Vite build output)           | —    |
| `postgres` | Render Postgres 17             | Basic-1gb, Frankfurt      | —                               | —    |

All in region **Frankfurt**, workspace Hobby. `web` and `api` are served under **one origin**
(ADR-002): the static site rewrites `/v1/*` and `/public/*` to the API service, so cookies are
first-party and no CORS is needed.

### 1.2 Release by SHA

- **Auto-deploy off** on every service. A release is one commit SHA of `main` with CI green.
- Order of a release: (1) run migrations with the migration role (§1.3) as a Render one-off job
  from that SHA; (2) deploy `api` and `worker` from the same SHA; (3) deploy `web` from the same
  SHA. The SHA is recorded in the release evidence (blueprint §8) with the date and the results
  of the ADR-003 checks.
- `render.yaml` (infrastructure as code) is committed in the first LEV-005 PR; it names the SHA
  only through the deploy action, never a branch.

### 1.3 Database roles

- **Owner / migration role** `levyrail_owner`: owns the schema, runs `drizzle` migrations, is
  used only by the one-off migration job. Its URL is the secret `MIGRATION_DATABASE_URL`, set on
  the job only.
- **Runtime login role** `levyrail_runtime`: `LOGIN`, member of `levyrail_app` only; no owner,
  no `BYPASSRLS`, no `CREATEROLE`. Its URL is `DATABASE_URL` on `api` and `worker`.
- If Render Postgres cannot create this split, LEV-005 stops at ADR-003 check 1 and the founder
  decides (reopen ADR-003).
- **The API refuses to start on a privileged login (issue #514, hard rule 2).** `DATABASE_URL`
  is typed by hand on Render; the owner's "Internal Database URL" would make the API the table
  owner and row-level security would not apply. In `staging` and `production`, `main()` opens the
  app pool's first connection **before** the port and before any route, and reads, for both
  `session_user` and `current_user`, from `pg_roles` and `pg_class` (readable by any role):
  `rolsuper`, `rolbypassrls`, and whether the role is a member (`pg_has_role(..., 'MEMBER')`, which
  includes owning, with or without INHERIT) of the owner of any table of schema `public`, and
  whether it is a member of any role that is a superuser or has BYPASSRLS (it could `SET ROLE`
  into it). Any `true` stops the process with
  a fixed message: `database role check failed: DATABASE_URL must be the runtime login (not a
superuser, not BYPASSRLS, not an owner of schema public, its tables or functions, or of the database,
not with CREATE on schema public or the database, not a member of such a role, of a privileged role
or of both runtime roles)`;
  no message holds a host, a
  user name, a password or the URL, the pools are closed and no port is opened. If the check
  **cannot run** (the database is away or does not answer within 3 s), the process still starts,
  so `/health` answers (liveness, §1.6; the behaviour of `main.test.ts` "the database being
  away"), but `/v1/*` and `/public/*` answer `503 service_unavailable` with `Retry-After: 5` and
  touch no database until a retry (every 5 s) completes the check; a retry that finds a
  privileged login logs the fixed refusal line, closes the server and the pools, and exits with
  code 1. Nothing is ever served on a login that was not checked.
  When `DATABASE_URL_AUTH` is set the auth pool's login gets the same tests; when it
  is not, the auth pool shares the login already checked. In `development` the check does not run
  (the tests and the local database use a superuser). It does not replace `rls-smoke` (release
  check 2), which also checks grants and policies.
- **The worker refuses it too (issue #514, C1).** The same four tests, on a connection of its own with the worker's `DATABASE_URL`, as
  `assertRuntimeLogin` of `packages/db` (the API keeps its copy until C2 moves it to this one). In
  `staging` and `production`, `main()` asks after the configuration is read and **before the
  first claim and the first heartbeat**. A privileged login ends the process with code 1 and the
  same fixed message (no host, user name, password or URL), the pool closed. If the test
  **cannot run** (database away, no answer within 3 s) the worker stays up but claims no job and
  writes no heartbeat (so `/ready` of the API reports the worker as missing); it logs one fixed
  line and asks again every 5 s; a later answer "privileged" ends the process the same way.
  The question is asked on a connection of its own, opened for one answer and closed at once (connect and answer bounded by the same 3 s), never on the worker's pool: a database that accepts and never speaks leaves no connection waiting, and `SIGTERM` during the wait ends the worker at once (a signal that arrives while one question is open waits for that answer, at most 3 s). In `development` there is no test.
  Tests: `apps/worker/test/role-guard.pg.test.ts` (real roles: superuser, BYPASSRLS, table
  owner, member of the owner with and without INHERIT, member of a superuser or BYPASSRLS role,
  a URL that sets such a role — each refused, no heartbeat, pool closed; the runtime login runs
  and two tenants stay separate; a superuser runs in `development`),
  `apps/worker/test/role-guard.test.ts` (retry, one log line, stop while waiting) and
  `packages/db/test/role-guard.test.ts` (only a plain `false` in every column passes).
  Tests (`apps/api/test/role-guard.pg.test.ts`, real PostgreSQL, roles created with `CREATE ROLE`
  in the test database): in `production` a superuser login, a BYPASSRLS login, the owner login and
  a login that is a member of the owner (also without INHERIT), a login that is a member of a
  BYPASSRLS or superuser role, and a plain login whose URL sets such a role (`options=-c role=`)
  each refuse with the fixed message (no URL, host or
  password in it, port never opened, pools closed); `levyrail_runtime` (member of `levyrail_app`
  only) starts; the same superuser login starts in `development`; a catalog query that fails or hangs leaves `/v1/*` and `/public/*` at 503 while
  `/health` answers, the gate opens when a retry succeeds, and a late refusal calls the exit
  callback once; a privileged `DATABASE_URL_AUTH` refuses while the app URL is fine; two tenants, one runtime login: it still sees only its own rows after start-up.

### 1.4 Environment variables

| Variable                                                                            | Services         | Secret | Value / rule                                                             |
| ----------------------------------------------------------------------------------- | ---------------- | ------ | ------------------------------------------------------------------------ |
| `LEVYRAIL_ENV`                                                                      | api, worker, job | no     | `production` (exact match; anything else refuses to start in production) |
| `DATABASE_URL`                                                                      | api, worker      | yes    | runtime role (§1.3)                                                      |
| `MIGRATION_DATABASE_URL`                                                            | migration job    | yes    | owner role                                                               |
| `LEVYRAIL_API_KEY_PEPPER`                                                           | api              | yes    | 32 random bytes, base64; rotating it invalidates every API key           |
| `LEVYRAIL_SESSION_SECRET`                                                           | api              | yes    | 32 random bytes, base64; signs the dashboard session cookie (§3.3)       |
| `LEVYRAIL_CRED_<REF>`                                                               | worker           | yes    | WordPress Application Password; read in development only (ADR-006 §2.2)  |
| `ANTHROPIC_API_KEY`                                                                 | worker           | yes    | founder's key; only the worker calls the model (ADR-004b §5)             |
| `LEVYRAIL_MODEL_ID`                                                                 | worker           | no     | `claude-haiku-5-5` (pinned price version)                                |
| `LEVYRAIL_GEN_MAX_INPUT_TOKENS`                                                     | worker           | no     | 90000 (spec LEV-004 §2)                                                  |
| `LEVYRAIL_GEN_MAX_OUTPUT_TOKENS`                                                    | worker           | no     | 4000                                                                     |
| `LEVYRAIL_COST_CURRENCY`                                                            | api, worker      | no     | `USD`                                                                    |
| `LEVYRAIL_CMS_TIMEOUT_MS`                                                           | worker           | no     | default                                                                  |
| `LEVYRAIL_WORKER_POLL_MS`, `LEVYRAIL_WORKER_BATCH`, `LEVYRAIL_WORKER_LEASE_SECONDS` | worker           | no     | defaults                                                                 |
| `PORT`                                                                              | api              | no     | set by Render                                                            |

**Never set in production** (development allowances, ADR-001b/001c): `LEVYRAIL_DEV_PRIVATE_HOSTS`,
`NODE_EXTRA_CA_CERTS`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`. With
`LEVYRAIL_ENV=production` the API and worker **refuse to start** if any of them is set, **even
to an empty string**. Today `apiRuntime` (API) and the worker already refuse
`LEVYRAIL_DEV_PRIVATE_HOSTS` and `NODE_EXTRA_CA_CERTS` (WordPress host and CA settings); LEV-005
adds the provider settings `ANTHROPIC_BASE_URL` and `ANTHROPIC_CUSTOM_HEADERS` to the worker's
gateway configuration and to the API. Tests: each forbidden variable × each production entry
point (API start, worker start, migration job), set to a value and set but empty → exit non-zero
before any connection. Tax-era variables (`LEVYRAIL_QUOTE_SIGNING_JWK`,
`LEVYRAIL_KNOWLEDGE_*`, `LEVYRAIL_PII_KEK`) disappear with the archive (LEV-005a).

### 1.5 Secrets without commits

Secrets are entered by the founder in the Render dashboard, in **three environment groups, each
attached only to the service that needs it** (no shared secret group):

| Group              | Attached to        | Variables                                                                           |
| ------------------ | ------------------ | ----------------------------------------------------------------------------------- |
| `levyrail-api`     | `api`              | `DATABASE_URL` (runtime role), `LEVYRAIL_API_KEY_PEPPER`, `LEVYRAIL_SESSION_SECRET` |
| `levyrail-worker`  | `worker`           | `DATABASE_URL` (runtime role), `LEVYRAIL_CRED_<REF>`, `ANTHROPIC_API_KEY`           |
| `levyrail-migrate` | migration job only | `MIGRATION_DATABASE_URL` (owner role)                                               |

Non-secret settings (`LEVYRAIL_ENV`, model and limits, worker timings) are plain variables on
each service. The migration URL therefore never reaches the API or the worker, and the WordPress
and provider credentials never reach the API. Nothing secret is in `render.yaml`, the repository,
CI or logs. The
Anthropic key and the WordPress Application Passwords are created by the founder and pasted
directly into Render; the agents never see them. `render.yaml` lists the variable **names** with
`sync: false`.

### 1.6 Health checks

- `api`: `GET /health` → `200 {"status":"ok"}` without touching the database (liveness); a new
  `GET /ready` → `200` only when a `select 1` as the runtime role succeeds within 2 s and the
  database's latest migration is the build's last migration **or a later one whose history
  contains the build's last migration** (readiness; Render health check path). "Later" makes a rollback to an older SHA possible after a
  migration has run (issue #273): migrations are forward-only and must stay compatible with the
  previous release (expand first, contract in a later release). A database that is behind the
  build, or at the same point with another hash, is not ready; so is one that is later but lacks
  the build's migration (another history, issue #292), and one whose history cannot be read.
  The answer's header
  `Levyrail-Schema` is `current` or `ahead`.
  The header `Levyrail-Env` names the environment the process started as (`development`, `staging` or
  `production`; one of three fixed words, on the 200 and on the 503). The release check compares it with
  the service's role: a live service that says `staging` is not production (`docs/runbook/staging-to-production.md` §2).
  The runtime role reads it through a SECURITY DEFINER function `levyrail_schema_version()`
  (owner-defined, `EXECUTE` granted to `levyrail_app`) that returns only the newest migration's
  hash and time, and `levyrail_schema_has(hash)`, which says whether a given migration hash was
  applied; the role gets no other access to the `drizzle` schema. Tests: readiness succeeds
  as the runtime role, fails on a mismatched hash, and the runtime role cannot run DDL (`CREATE
TABLE`, `ALTER`, `DROP` → permission denied).
- `worker`: no HTTP port. It writes a heartbeat (`worker_heartbeats`: worker id, release SHA,
  `seen_at`) every poll; `/ready` of the API reports the newest heartbeat age (not a gate). A
  stale heartbeat (> 3 polls) is an alert in LEV-009.

## 2. Public WordPress site for the demo

- **Where:** self-hosted by the founder (founder decision), on a small VPS or managed WordPress
  host in the EU, one site, own domain or subdomain (e.g. `demo-blog.<domain>`).
- **HTTPS:** a real publicly trusted certificate (Let's Encrypt). No development CA anywhere in
  the chain; the worker connects with default certificate verification (ADR-003 check 4).
- **Technical account:** a dedicated WordPress user `levyrail-bot` with the **Author** role (can
  publish its own posts, no plugin/theme/user rights). Its **Application Password** is created
  by the founder and sealed with `packages/db/src/ops/seal-cms-site.ts` (ADR-006 §2.2).
- **Draft pool:** drafts owned by `levyrail-bot`, seeded with `infra/seed-wordpress.sh`
  adapted to the public site; post IDs registered in `cms_drafts` by a one-off SQL script run by
  the migration job (until LEV-007 automates it).
- **Theme:** any theme whose single-post `<body>` carries the core `postid-<n>` class
  (Twenty Twenty-Four/Five do); the verifier's public marker check (ADR-001c) needs it. Checked
  once with a published test post before the demo.
- **Hardening:** XML-RPC off, REST API on, comments off, automatic minor updates on, admin login
  rate-limited; backups by the host.

## 3. Minimal dashboard (`apps/web`, ADR-002)

Claude owns `apps/web` (R6). Code starts only after this spec is merged.

### 3.1 Screens (from `dashboard-screens.md`)

1. **Work queue**: pending and recent actions of the operator's client(s); filter by site and
   state.
2. **Action detail + review**: exact snapshot (title, content, site, post id, draft version,
   snapshot hash), requester, expiry; approve/reject sends the displayed `snapshot_hash`.
3. **Private receipt**: the four axes separately (authorization, execution, verification,
   cost with the four values of ADR-004b §4; pending never "0").
4. **Public receipt** (signed out): `GET /public/receipts/{public_id}` returning the
   api-spec §4.3 allowlist projection only. Development-allowed evidence (`dev_allowed`) is never
   public and never makes a receipt eligible.

### 3.2 API additions

- `GET /v1/actions?state=&site_id=&cursor=` (list for the work queue; same tenant rules as
  `GET /v1/actions/{id}`).
- `GET /public/receipts/{public_id}` (no auth; allowlist of api-spec §4.3). A `public_id` (random
  128-bit) exists only when **all** gates of api-spec §4.3 hold: execution SUCCEEDED, the verified
  run has passing **public** evidence (never `dev_allowed`), and an **operator of that client has
  recorded the selection for publication** (user and time stored, append-only). An eligible but
  unselected receipt, a withdrawn selection or an unknown id all answer the **same generic 404**.
  ADR-005 states these gates and its acceptance tests cover each one (selection by another
  client's user refused; unselected → 404; dev-allowed → never public).
- `POST /v1/session` / `DELETE /v1/session` (§3.3).
- These change the API: **ADR-005 (public receipt id and projection, session for the demo) is
  written and merged before their code.**

### 3.3 Sign-in for the demo (before LEV-006)

> **Superseded by ADR-005** (Brief 34): sign-in is by magic link, with self sign-up, sessions,
> CSRF, self-service keys and the Free tier as written there. The text below is kept for history.

**Proposal (recommended):** one or two seeded operator accounts (`users` rows of the demo
client org, with a password hash in a new `user_credentials` table). The hash is **salted and
versioned**: `scrypt$v1$N=131072,r=8,p=1$<16-byte salt, base64>$<32-byte key, base64>`; the
version lets the work factor rise later (re-hash on next sign-in). `POST /v1/session` checks
email + password with a constant-time comparison (generic 401) and is **throttled in the
database** (`sign_in_attempts`: per account and per client IP, e.g. 5 failures per 15 minutes
then refusal), so the limit survives restarts and applies across replicas. It sets an
**HTTP-only, Secure, SameSite=Strict, signed session cookie** (`LEVYRAIL_SESSION_SECRET`,
8 h absolute expiry, server-side `sessions` row so it can be revoked). Every write needs the
cookie **and** a CSRF token header (double submit). The session's user is the approval actor;
tenant scope comes from the user's org (hard rule 2). Accounts are created by a one-off script
run by the migration job; no sign-up screen. The chosen sign-in design is written in ADR-005
before any session code.

Alternatives (founder question 1): (b) HTTP Basic auth in front of the dashboard plus the
approver's API key held server-side — simpler, but the approver identity would be the key, not a
person, and Basic auth cannot be revoked per session; (c) magic links by e-mail — needs an
e-mail provider, out of scope.

### 3.4 Tests required for the dashboard

- Two clients and two sites in fixtures; a tenant switch with a delayed response discards the
  old response; a direct link to another client's action shows the API's 404.
- Approve sends exactly the displayed snapshot hash; a changed snapshot shows INVALIDATED and
  requires a new review.
- Pending cost is shown as pending, never 0; fractional amounts shown from the server's
  rounded-up value with the exact value on hover.
- Public receipt: signed-out request returns only allowlisted fields; a dev-allowed receipt is
  not public.
- Build output contains no secret (grep the bundle for the session secret, keys, `LEVYRAIL_CRED`).

## 4. PR order for LEV-005 and the tests each needs

| #   | PR                                                                                   | Owner  | Required tests                                                                                          |
| --- | ------------------------------------------------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------- |
| 1   | LEV-005a: tax packages to `archive/`, tax CI steps removed (Brief 33-A A4)           | Claude | CI green without tax steps; no import from running code into `archive/`; migrations untouched           |
| 2   | ADR-005: public receipt id + projection, demo session, `GET /v1/actions` list (docs) | Claude | —                                                                                                       |
| 3   | API start-up refusal of development variables in production (api + gateway)          | Claude | start with each forbidden variable and `LEVYRAIL_ENV=production` → exit non-zero                        |
| 4   | `/ready`, worker heartbeat (migration + worker)                                      | Claude | ready fails on wrong migration / no DB; heartbeat written per poll; two-tenant N/A (no tenant data)     |
| 5   | Sessions: `user_credentials`, `sessions`, `POST/DELETE /v1/session`, CSRF            | Claude | wrong password generic 401; rate limit; cookie flags; CSRF required on writes; two tenants cannot cross |
| 6   | `GET /v1/actions` list + public receipt route and `public_id`                        | Claude | two tenants and two sites; allowlist exact; dev_allowed never public                                    |
| 7   | `apps/web` scaffold, generated client, work queue + action detail                    | Claude | §3.4 tenant-switch, direct-link and snapshot-hash tests                                                 |
| 8   | `apps/web` receipts (private + public)                                               | Claude | §3.4 cost and public tests; bundle secret scan                                                          |
| 9   | `render.yaml`, migration job, seed scripts for the demo client and drafts            | Codex  | dry-run render blueprint validation; seed idempotent                                                    |
| 10  | Release evidence: ADR-003 checks 1–5 on the deployed SHA, demo runbook executed      | Codex  | recorded results; a failed check blocks the demo                                                        |

Each code PR follows R1–R3 (independent subagent review for core areas; Codex review gate).

## 5. Founder questions

1. Sign-in for the demo: the session-cookie proposal of §3.3, or one of the alternatives?
2. Domain names for the dashboard (`app.<domain>`) and the demo blog (`demo-blog.<domain>`).
3. Where the public WordPress site runs (VPS or managed host) — founder's choice, needed before
   PR 9.
