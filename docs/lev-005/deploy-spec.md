# LEV-005 deploy — spec for the staging and production setup (C7, Brief 34d)

- Status: draft for review (rule 8: agreed before code). Docs only.
- Owner: C7 Deploy. Amends `docs/lev-005/spec.md` §1.1, §1.4, §1.5, §1.6 where it says so; every
  other line of that spec stands.
- Sources: ADR-003 (hosting and the five checks), ADR-005 §2.5, §2.10, §2.13 (limits, quota,
  variables), ADR-005a (`levyrail_auth`, `DATABASE_URL_AUTH`), `docs/lev-005/spec.md` §1,
  `docs/progress/2026-11-30-c2-1.md` (hand-over), issues #176, #192, #212, #237.
- Render facts below were read on 30/11/2026 from `https://render.com/schema/render.yaml.json` and
  the Render docs (blueprint spec, cron jobs, health checks, one-off jobs, notifications,
  redirects and rewrites, rollbacks). They are re-checked by the blueprint test (§9), not trusted.

## 1. What the Render documentation changes in LEV-005 §1

| LEV-005 said                                                          | Render does                                                                                                                            | Decision                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| §1.5: three environment **groups**, secrets listed with `sync: false` | "You can't apply `sync: false` to environment variables defined in an environment group … Render ignores the variable."                | Secrets are **service-level** variables with `sync: false`. The separation of §1.5 is kept (the migration URL never reaches `api` or `worker`; the provider and WordPress credentials never reach `api`).                                      |
| §1.2: migrations as "a Render one-off job"                            | A one-off job runs with the **base service's** environment; a Blueprint cannot declare a job.                                          | The migration job is a **cron service** `levyrail-migrate` with a schedule that never fires (`0 0 31 2 *`), started with "Trigger Run" (dashboard or API). Render guarantees one active run at a time.                                         |
| §1.1: `node apps/api/dist/main.js`                                    | —                                                                                                                                      | The repository has no build step: workspace packages are TypeScript source. Images run TypeScript with `tsx`, installed from the lockfile (§2). A build-to-JS change would touch packages of every other owner and is not needed for the beta. |
| §1.6: `/ready` is the health check path                               | Unhealthy running instances are **restarted**; a new deploy that is not healthy in 15 minutes is cancelled, the old one keeps serving. | Keep `/ready` as `healthCheckPath` (a release whose migration was not run fails safe). Risk: a database outage restarts the API; accepted for the beta, see §10 for the rollback consequence.                                                  |
| §1.1: `web` rewrites `/v1/*`, `/public/*` to the API                  | A rewrite destination "can be either a path or a full, publicly accessible URL"; rules cannot apply to the domain root.                | Used as specified. That cookies, `POST` bodies and `Set-Cookie` pass through the rewrite is **not** documented: it is a release check (§8, check W).                                                                                           |
| (nothing on alerts)                                                   | Render e-mails/Slacks on failed deploy, **failed cron run**, unhealthy service; no metric thresholds.                                  | A failing cron run is the alert channel (§6): it needs no e-mail provider of ours.                                                                                                                                                             |

## 2. Images

**One Dockerfile per service** in `infra/docker/` (`worker.Dockerfile`, `tools.Dockerfile`,
`api.Dockerfile` once `apps/api/src/main.ts` is on `main`), build context = repository root. One
file per service because the Blueprint schema has **no build-target field** (checked 30/11):
Render builds the last stage of the file it is given. Each file has an `install` stage and a run
stage, and `docker compose` builds the same files.

- base: `node:24-bookworm-slim` (`.nvmrc` is 24); `pnpm` (build stage only) at the version
  `package.json` pins, and `tsx` as a dependency of the `@levyrail/infra` package at the version the
  lockfile resolves for the root (a test compares both), so the build runs the dependency tree CI
  tested and nothing is resolved from a semver range at build time;
- install stage: `pnpm install --frozen-lockfile --prod --filter "@levyrail/<app>..."`, i.e. the app
  and its workspace dependencies only (checked on 30/11: with that install and `tsx`, the `api`,
  `worker` and `migrate` entry points all load and reach their own configuration check); the run
  stage copies `node_modules`, `packages` and **its own** `apps/<app>` only, so the API image
  carries no worker code and the worker image no API code; `tools` holds `apps/migrate` (the seed
  and the probe join it later, started with a different `dockerCommand`);
- the run stage has no `pnpm`, and the code in it belongs to root (read-only for the user that runs
  it); it runs as the unprivileged `node` user and starts `tsx apps/<app>/src/main.ts`;
- no secret and no `.env` in any layer (`.dockerignore` excludes `.env*`, `.seed`, `.backups`,
  `node_modules`, `.git`, `docs`, `tests`, `apps/web`); no development CA in the image (the compose
  file mounts it, Render never has it);
- the image build itself needs a Docker daemon: `infra/test/docker.test.ts` builds each image and
  checks the refusal on a bare production start when `LEVYRAIL_TEST_DOCKER_BUILD=1`; the static
  checks and `docker compose config` run everywhere.

`infra/backup/Dockerfile` is separate: `postgres:17` client tools, `gnupg`, `rclone`, bash (§5).

## 3. Services (`render.yaml`, Frankfurt, workspace Hobby)

| Name               | Render type / runtime                     | Plan        | Notes                                                                                                                                                                                     |
| ------------------ | ----------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `levyrail-api`     | `web`, `api.Dockerfile`                   | `starter`   | `healthCheckPath: /ready`; `autoDeployTrigger: off`; listens on the `PORT` Render sets                                                                                                    |
| `levyrail-worker`  | `worker`, `worker.Dockerfile`             | `starter`   | no port; `autoDeployTrigger: off`; `maxShutdownDelaySeconds: 60` ≥ the worker's job budget (35 s by default) so a SIGTERM does not cut a dispatch (rule 5)                                |
| `levyrail-migrate` | `cron`, `tools.Dockerfile`                | `starter`   | schedule `0 0 31 2 *` never fires; run by hand per release (§7); command: migrations, then the demo seed (§5); secrets: `LEVYRAIL_RUNTIME_ROLE_PASSWORD` (the owner's URL is a reference) |
| `levyrail-backup`  | `cron`, `infra/backup/Dockerfile`         | `starter`   | nightly 02:17 UTC (§5)                                                                                                                                                                    |
| `levyrail-probe`   | `cron`, `tools.Dockerfile`                | `starter`   | every 5 minutes (§6), command `tsx infra/alerts/probe.ts`                                                                                                                                 |
| `levyrail-web`     | `web`, `runtime: static`                  | free static | rewrites `/v1/*`, `/public/*` to the API and everything else to `index.html`; security headers; built from `apps/web` (`pnpm --filter @levyrail/web build`, publish `apps/web/dist`)      |
| `levyrail-landing` | `web`, `runtime: static`                  | free static | placeholder page and the same headers (§9); content and domain later                                                                                                                      |
| `levyrail-db`      | `databases`, `postgresMajorVersion: "17"` | `basic-1gb` | database `levyrail`, user `levyrail_owner` (the owner role); **`ipAllowList: []`: private network only** (Render's own example for "only allow internal connections"); no pooler          |

`autoDeployTrigger: "off"` (quoted: a bare `off` is a boolean to some YAML readers) on every service;
a release is one commit SHA of `main` with CI green, deployed on purpose (§7). Domains are not
declared until the founder owns them. The static site's rewrites name the API as
`https://levyrail-api.onrender.com`, the address of a service called `levyrail-api`; if Render gives
another one, or a custom domain exists, the two lines change (runbook, check W).

## 4. Variables and secrets

Names only in `render.yaml`, and each variable has exactly **one** of four forms: a plain `value`
(non-secret), `sync: false` (Render asks for it **once**, when the Blueprint is first created; one
added later is entered by hand in the dashboard: the runbook lists each), `generateValue: true`
(Render makes a base64 256-bit value, which nobody has to see or paste) or a `fromDatabase`
reference. A test refuses a literal value for a secret-looking name.

| Variable                                                                                    | Service(s)                          | Form                                             | What it is                                                                                                                                                              |
| ------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LEVYRAIL_ENV`                                                                              | api, worker, migrate, probe, backup | value                                            | `production` (staging too: the stack is the production configuration)                                                                                                   |
| `DATABASE_URL`                                                                              | api, worker                         | `sync: false`                                    | `postgres://levyrail_runtime:<LEVYRAIL_RUNTIME_ROLE_PASSWORD>@<internal host>:5432/levyrail` (LEV-005 §1.3); the password in letters and digits, it goes in a URL       |
| `DATABASE_URL_AUTH`                                                                         | api                                 | `sync: false`, **added with the sign-in routes** | role `levyrail_auth_runtime` (ADR-005a §2.4); never equal to `DATABASE_URL`; not in the file until C2's code reads it                                                   |
| `MIGRATION_DATABASE_URL`                                                                    | migrate                             | `fromDatabase.connectionString`                  | the owner's, from the database itself                                                                                                                                   |
| `LEVYRAIL_RUNTIME_ROLE_PASSWORD` (and `LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD` with 3b)        | migrate                             | `sync: false`                                    | chosen by the founder (`openssl rand -hex 24`); the job stores only a SCRAM verifier                                                                                    |
| `LEVYRAIL_API_KEY_PEPPER`, `LEVYRAIL_SESSION_SECRET`, `LEVYRAIL_IP_HASH_KEY`                | api                                 | `generateValue`                                  | 32 bytes, base64. **Copy the pepper to the password manager** after the first deploy: rotating or losing it invalidates every API key                                   |
| `LEVYRAIL_TURNSTILE_SECRET`, the e-mail provider and its key, `LEVYRAIL_APP_ORIGIN`         | api                                 | `sync: false` / value                            | **added when the sign-in code that reads them is released** and the founder has the accounts (§11); production refuses fakes (ADR-005 §2.13)                            |
| `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`                                    | backup                              | `fromDatabase`                                   | the owner's; `PGSSLMODE=require` (value)                                                                                                                                |
| `BACKUP_GPG_PUBLIC_KEY`, `BACKUP_GPG_RECIPIENT`, `BACKUP_REMOTE`, `RCLONE_CONFIG_OFFSITE_*` | backup                              | `sync: false`; `…_TYPE=s3` is a value            | **FOUNDER** (§11): the public key and its fingerprint, a bucket                                                                                                         |
| `LEVYRAIL_CRED_WP_EUROVN_BLOG`                                                              | worker                              | `sync: false`                                    | `username:application password` of the demo blog (`credential_ref` `WP_EUROVN_BLOG` of the seed); internal demo only. `ANTHROPIC_API_KEY` waits for LEV-004c (deferred) |
| `LEVYRAIL_SEED_DEMO`, `LEVYRAIL_DEMO_BLOG_URL`, `LEVYRAIL_DEMO_BLOG_DRAFTS`                 | migrate                             | value / `sync: false`                            | the seed (§5); a site without its address is skipped                                                                                                                    |
| `LEVYRAIL_PROBE_API_URL`                                                                    | probe                               | `sync: false`                                    | the API's public https address                                                                                                                                          |
| `LEVYRAIL_TRUSTED_PROXY_HOPS`                                                               | api                                 | value                                            | `0` until measured on staging (§8 check W; fail safe: the socket address)                                                                                               |
| `LEVYRAIL_DB_POOL_MAX`, `LEVYRAIL_REQUEST_TIMEOUT_MS`                                       | api                                 | value                                            | `10`, `10000` (apps/api/src/main.ts); the worker reads the pool variable once C1 adds it (issue #237); see §10                                                          |
| `LEVYRAIL_FREE_DAILY_ACTIONS`, `LEVYRAIL_FREE_MAX_KEYS`, `LEVYRAIL_SIGNUPS_PER_IP_DAY`      | api                                 | value                                            | first-week values `20`, `3`, `3` (ADR-005 defaults 100, 10, 5); a one-line edit each                                                                                    |
| `LEVYRAIL_COST_CURRENCY`; worker timings                                                    | api; worker                         | value or default                                 | `USD`; defaults of LEV-005 §1.4                                                                                                                                         |

**Never in `render.yaml`:** `LEVYRAIL_DEV_PRIVATE_HOSTS`, `NODE_EXTRA_CA_CERTS`,
`ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, `LEVYRAIL_HUMAN_CHECK=fake`,
`LEVYRAIL_EMAIL_PROVIDER=console|fake`. Static-site headers: CSP allowing scripts and frames only
from `'self'` and `https://challenges.cloudflare.com` (the landing page: neither), `frame-ancestors
'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, HSTS (the sign-in token
is in a fragment, ADR-005 §2.1).

## 5. Seed, backup and restore

**Seed** (`infra/seed/`, run by the migration job's image as a second command after the migrations):
reads a manifest (`infra/seed/demo.json`: orgs, sites, agents, drafts) and creates, **idempotently**
(re-running changes nothing and duplicates nothing), the internal demo client **EuroVN** with its
WordPress site and draft pool, and the sample workspace content. The manifest holds `credential_ref`
names only, never a credential. Runs as the owner role; every row is written with the same checks
the API's own functions apply (parent in the same org). "EuroVN" is the name `BETA_SCOPE.md` §2 gives
the internal workflow; the manifest is the one place that names it (rule 16: no code assumes one org).

**Backup** (`levyrail-backup`, 02:17 UTC): `infra/backup/daily.sh`. It dumps the database with the
owner login (the `PGHOST PGPORT PGDATABASE PGUSER PGPASSWORD` of the database itself, given to the job
as `fromDatabase` references, never typed; `PGSSLMODE=require` because the owner's password crosses
the connection), encrypts to the **public** key in `BACKUP_GPG_PUBLIC_KEY` (armored text; the
fingerprint in `BACKUP_GPG_RECIPIENT` must be its primary key's; a private key pasted by mistake is
refused before anything is imported), then copies the checksum and the archive to `BACKUP_REMOTE`
(a **named** rclone remote and path, such as `offsite:levyrail-backups/staging`; a bare path or a
typo is refused, because rclone would take it for a local directory) through rclone configured only
by environment variables (`RCLONE_CONFIG_OFFSITE_*`, secrets). Both files are looked for on the
remote **by name and by size** before anything else is touched; a failed or cut-short upload is
withdrawn. Sundays (UTC) also leave a weekly copy, checked the same way. Only then does it prune to
14 daily and 8 weekly copies (never below 7 and 4), newest first by the timestamp in the name, **only
names of this job's own shape**, and never when the night's copy would itself be pruned (a clock
that is behind): the run fails instead. One remote path per environment: staging and production
must not share one. A backup that cannot be uploaded **fails the run** (so Render notifies).
Render's own daily backups and 3-day point-in-time recovery remain the first layer; this is the
second, portable one. **Restore:** `infra/backup/restore.sh`; `drill.sh` is the one-command drill
(backup → restore into a new database → `verify-restore.sh`, which needs Node and the migration
journal and so runs from a checkout), recorded in `docs/lev-005/restore-drill-<date>.md`.

## 6. Alerts

Render notifies by e-mail or Slack when a **cron run fails** and when a service is unhealthy or a
deploy fails (workspace setting, set by the founder once). `levyrail-probe` turns every other
signal into a failed cron run:

- `infra/alerts/rules.json` lists each rule: source, threshold, severity, `enabled`.
- `infra/alerts/probe.ts` fetches `GET /ready` and `GET /health` of `LEVYRAIL_PROBE_API_URL` and
  evaluates the rules; exit code 1 and a one-line reason (no tenant data, no URL with secrets) when
  a rule is breached.
- **Now:** API answers `200` within 2 s; the worker heartbeat in `/ready`
  (`worker.heartbeat_age_ms`, LEV-005 §1.6) is no older than 2 minutes. The worker beats before each
  claim and a claimed batch may run for a whole 60 s lease, so a threshold of three polls (3 s)
  would alert on a healthy, busy worker. A healthy run prints which rules are **not watched**
  (`probe ok (4 rules checked; NOT watched, …)`), so that "ok" is never read as full coverage;
  `rules.json` is validated at every run (known operator, boolean `enabled`, an enabled rule only on
  what the probe can observe) and a bad file fails the run.
- **Not yet possible without code in another area** (rules exist with `enabled: false` and a
  `needs:` field; each has an issue):
  - 5xx rate of real traffic → C2 (a counter on `/ready`, or Render log streams, which need the
    founder's log provider);
  - verifier queue age and number of `UNKNOWN` outcomes, and reserved/metered cost against budgets
    → C1 `need-migration`: `ops_snapshot()` returning aggregates only (no tenant data), executable
    by one new login role `levyrail_ops` (ADR-005a pattern);
  - provider spend → the founder sets a monthly spend limit in the Anthropic console (the only
    cap that does not depend on our code).

## 7. Release and rollback by SHA

Numbered, in this order, every release:

1. CI is green on a `main` SHA.
2. Deploy `levyrail-migrate` at that SHA (dashboard "Deploy a specific commit", or the API
   `commitId`), then Trigger Run. Read its one-line result (`migrated: last migration <hash>; runtime
role … ok; auth role … ok`). A failed run stops the release.
3. Deploy `api`, `worker` and `web` at the same SHA. **This step restarts `api` and `worker`, and it
   must come after step 2**: a connection opened before the job revoked `TEMPORARY` keeps its temporary
   namespace until it is closed (PostgreSQL checks the privilege once, when a session first needs it),
   so the first release that carries a database privilege change is not done until both have been
   redeployed.
4. Run the §8 checks that apply and record SHA, date and result of each in the release evidence.

**Rollback:** deploy the previous good SHA with the same steps (or Render's "Rollback" to a previous
deploy, which reuses the build artifact). Migrations are **forward only** and each must be compatible
with the previous release (expand, then contract in a later release); that rule goes in the runbook
and in `docs/review-checklist.md` by C4's decision.

**Known blocker (issue #273, PR #279 of C2):** `/ready` returns `503 schema` unless the database's
newest migration **equals** the build's, so an older build never becomes healthy after a newer
migration ran, and Render cancels its deploy. PR #279 makes it ready when the database is at or
**ahead of** the build. Until it is merged, a rollback is only possible before the next migration is
applied.

## 8. Release checks on the deployed stack (ADR-003, ADR-005a)

Scripts under `infra/checks/` print one line per finding and exit non-zero on failure; the runbook
records SHA, date and result for each. A finding names a check, a role or a table, never a row or a
value.

1. **Roles.** The migration job makes these checks on every release (owner/runtime split;
   `levyrail_runtime` member of `levyrail_app` only; `levyrail_auth_runtime` member of
   `levyrail_auth` only; none owns an object, none has `BYPASSRLS`, `SUPERUSER`, `CREATEROLE`;
   `has_function_privilege` true/false per ADR-005a §2.5 on the reviewed sign-in list; no table,
   column or sequence privilege for the auth roles; no grant option; no `CREATE`; `TEMPORARY`
   revoked from `PUBLIC`, issue #212). `roles-report.ts` adds what the job cannot know: every
   member of the two groups, and who holds the admin option.
2. **RLS with two tenants** (`rls-smoke.ts`), as the runtime role on the seeded demo tenants, read
   only and rolled back (no throwaway orgs): each tenant context sees its own organisations and
   rows only, no context sees nothing, a write into the other tenant is refused, and the
   append-only tables keep their triggers and give the role no UPDATE/DELETE/TRUNCATE. Row by row
   behaviour of the append-only tables is `tests/critical` on the same migrations.
3. **PITR restore drill** + `verify-restore.sh`, with the measured time.
4. **Outbound HTTPS** from the worker (`outbound.ts`) to the demo WordPress sites and the model
   provider, default certificate verification; refuses to run with a CA override or
   `NODE_TLS_REJECT_UNAUTHORIZED=0` (issue #307: start-up does not refuse the latter yet).
5. **Logs without customer content** (`log-scan.sh`): the demo run is made with sentinel strings;
   the exported logs are searched for them and for text shaped like a secret.

- **W.** Web rewrite and proxy hops: a `POST` and a cookie pass `levyrail-web` → API; the number of
  `X-Forwarded-For` entries is measured and written to `LEVYRAIL_TRUSTED_PROXY_HOPS`.

## 9. Landing, feature flags, tests

**Landing:** a second static site with a placeholder page and the same security headers; custom
domain and content later (founder).

**Feature flags:** the only switches are environment variables read at start-up (rule 16); changing
one is an edit in the dashboard and a service restart, not a deploy. Those that exist: the
`LEVYRAIL_FREE_*` family and `LEVYRAIL_RL_*` limits (ADR-005), `LEVYRAIL_HUMAN_CHECK`,
`LEVYRAIL_EMAIL_PROVIDER`. Requested from C2: `LEVYRAIL_SIGNUPS_ENABLED` (default `true`; `false`
→ `503` on sign-up only). The org and system kill switches (ADR-008) are database state, not flags.

**Tests required** (rule 8; each PR names its own):

| PR  | Test                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | Images: a script builds each target when a Docker daemon exists (CI has none for this folder; the author's result is recorded) and, always, a static check: no `.env`/secret path in the context, non-root `USER`, `CMD` names an existing entry file                                                                                                                                                                                                                                                                                                                                 |
| P2  | `render.yaml` validates against Render's JSON schema (vendored copy, dated); every `type: web/worker/cron` has `autoDeployTrigger: off`; every variable of §4's secret column is `sync: false` and no value; no forbidden variable; region `frankfurt`, `postgresMajorVersion: "17"`; the sum of declared pool maxima fits the connection budget (§10); the migration URL (`MIGRATION_DATABASE_URL`) and the runtime password appear on `levyrail-migrate` only, and the owner's `PG*` references on `levyrail-migrate`-and-`levyrail-backup` only; `DATABASE_URL_AUTH` on `api` only |
| P3  | Seed: run twice on a real database → identical row counts; two orgs and two sites in the manifest; a row of org A never references org B; no credential value in the manifest or the database                                                                                                                                                                                                                                                                                                                                                                                         |
| P4  | Backup: backup → upload (local rclone remote) → prune keeps 14 + 8 → restore → verify on a local PostgreSQL; upload failure fails the run; drill record committed                                                                                                                                                                                                                                                                                                                                                                                                                     |
| P5  | Probe: against a stub API, each state (ready, 503 schema, 503 database, slow, stale heartbeat) gives the exit code and message of `rules.json`; disabled rules never fail                                                                                                                                                                                                                                                                                                                                                                                                             |
| P6  | Check scripts: role check passes on the migration job's roles and fails on each of: extra membership, `BYPASSRLS`, owned object, `levyrail_app` able to run a sign-in function (real PostgreSQL)                                                                                                                                                                                                                                                                                                                                                                                      |

## 10. Connection budget

`max_connections` of `basic-1gb` is **measured** on staging (`show max_connections`), not assumed.
The blueprint test holds this budget (constants in the test, updated with the measurement):
api pool `LEVYRAIL_DB_POOL_MAX` + auth pool (ADR-005a §2.3, small) + worker pool + migrate 1 +
backup 1 + probe 0 (it reads HTTP only) + 5 spare for an operator, all below
`max_connections − 3` (superuser reserve). The worker reads `LEVYRAIL_DB_POOL_MAX` once C1 adds it
(issue #237); until then its default of 10 is counted.

## 11. What the founder must supply (the stack runs without these, with fakes only outside production)

Render account and workspace (Frankfurt); the e-mail provider and key; the domains
(`app.`, API, `demo-blog.`); Cloudflare Turnstile keys; a GPG public key and an S3-compatible bucket
for off-site backups; WordPress Application Password(s); Anthropic key **and** a monthly spend limit
in the Anthropic console; Render notification e-mail or Slack. Each is a named secret or marked
line; nothing needs a code change when it arrives. Whether the Render Postgres owner has
`CREATEROLE` is ADR-003 check 1.

## 12. PR order

P0 this spec (docs) · P1 images and compose (#176) · P2 `render.yaml` + blueprint test · P3 migrate
job: `levyrail_auth_runtime`, `TEMPORARY` revoke, shared dev-variable list (core) · P4 seed (core) ·
P5 backup, restore drill (core) · P6 probe and alert rules · P7 release-check scripts and the
runbook · P8 landing placeholder. Each under ~400 hand-written lines, one concern, at most two
unmerged at once.
