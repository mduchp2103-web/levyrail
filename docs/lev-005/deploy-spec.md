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
  it); it runs as the unprivileged `node` user and starts `node --import /app/infra/node_modules/tsx/dist/loader.mjs apps/<app>/src/main.ts` (tsx as a loader, not the `tsx` command: that parent process ends the program 60 ms after a SIGTERM, F16-51);
- no secret and no `.env` in any layer (`.dockerignore` excludes `.env*`, `.seed`, `.backups`,
  `node_modules`, `.git`, `docs`, `tests`, `apps/web`); no development CA in the image (the compose
  file mounts it, Render never has it);
- the image build itself needs a Docker daemon: `infra/test/docker.test.ts` builds each image and
  checks the refusal on a bare production start when `LEVYRAIL_TEST_DOCKER_BUILD=1`; the static
  checks and `docker compose config` run everywhere.

`infra/backup/Dockerfile` is separate: `postgres:17` client tools, `gnupg`, `rclone`, bash (§5).

## 3. Services (`render.yaml`, Frankfurt, workspace Hobby)

| Name                 | Render type / runtime                     | Plan        | Notes                                                                                                                                                          |
| -------------------- | ----------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `levyrail-api`       | `web`, `api.Dockerfile`                   | `starter`   | `healthCheckPath: /ready`; `autoDeployTrigger: off`; port 8080                                                                                                 |
| `levyrail-worker`    | `worker`, `worker.Dockerfile`             | `starter`   | no port; `autoDeployTrigger: off`; `maxShutdownDelaySeconds` ≥ the worker's job budget so a SIGTERM does not cut a dispatch (rule 5)                           |
| `levyrail-migrate`   | `cron`, `tools.Dockerfile`                | `starter`   | schedule never fires; run by hand per release (§7); secrets: `MIGRATION_DATABASE_URL`, `LEVYRAIL_RUNTIME_ROLE_PASSWORD`, `LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD` |
| `levyrail-backup`    | `cron`, `infra/backup/Dockerfile`         | `starter`   | nightly (§5)                                                                                                                                                   |
| `levyrail-probe`     | `cron`, `tools.Dockerfile`                | `starter`   | every 5 minutes (§6)                                                                                                                                           |
| `levyrail-seo-check` | `cron`, `tools.Dockerfile`                | `starter`   | weekly, Monday 06:23 UTC; public pages only, no secret (docs/marketing/seo-automation.md §1.1); created by hand in Render, `autoDeployTrigger: off`            |
| `levyrail-web`       | `web`, `runtime: static`                  | free static | rewrites `/v1/*`, `/public/*`; security headers (§4); built from `apps/web` by C5's build command                                                              |
| `levyrail-landing`   | `web`, `runtime: static`                  | free static | placeholder only (§9); content later                                                                                                                           |
| `levyrail-db`        | `databases`, `postgresMajorVersion: "17"` | `basic-1gb` | database `levyrail`, user is the owner role; `ipAllowList` is a Scale/Enterprise feature, so network exposure is limited by credentials only (§8, check 1)     |

`autoDeployTrigger: off` on every Git-based service; a release is one commit SHA of `main` with CI
green, deployed on purpose (§7). Domains are not declared until the founder owns them (comment
marks the line).

## 4. Variables and secrets

Names only in `render.yaml`. A secret is `sync: false` (Render asks for it **once**, when the
Blueprint is first created; a secret added later is entered by hand in the dashboard: the runbook
lists each one). Non-secret values are plain `value:` entries.

| Variable                                                                                    | Service(s)                  | Secret                                   | Value in the repository                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------- | --------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LEVYRAIL_ENV`                                                                              | api, worker, migrate, probe | no                                       | `production` in `render.yaml`. A staging stack that runs the end-to-end test sets `staging` **by hand** on its api (ADR-005 §8 item 1, see below); production never                                                                                                             |
| `DATABASE_URL`                                                                              | api, worker                 | yes                                      | api: runtime role `levyrail_runtime` (LEV-005 §1.3); worker: `levyrail_worker_runtime` from migration 0107 (ADR-015 §2.4)                                                                                                                                                       |
| `DATABASE_URL_AUTH`                                                                         | api                         | yes                                      | `sync: false`; role `levyrail_auth_runtime` (ADR-005a §2.4); never equal to `DATABASE_URL`; not read while sign-up is off                                                                                                                                                       |
| `MIGRATION_DATABASE_URL`                                                                    | migrate                     | yes                                      | owner role                                                                                                                                                                                                                                                                      |
| `LEVYRAIL_RUNTIME_ROLE_PASSWORD`, `LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD`                     | migrate                     | yes                                      | both `sync: false`; chosen by the founder, two different values; the job stores only a SCRAM verifier                                                                                                                                                                           |
| `LEVYRAIL_API_KEY_PEPPER`, `LEVYRAIL_SESSION_SECRET`, `LEVYRAIL_IP_HASH_KEY`                | api                         | yes                                      | `generateValue: true` (Render makes 32 random bytes, base64, once; never typed)                                                                                                                                                                                                 |
| `LEVYRAIL_TURNSTILE_SECRET`, `LEVYRAIL_RESEND_API_KEY`                                      | api                         | yes                                      | `sync: false` (Render asks for each by name); not read while sign-up is off; **needs the founder's accounts** (§11)                                                                                                                                                             |
| `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`                                    | backup                      | by reference                             | `fromDatabase` of the database (the owner's); `PGSSLMODE=require` (value)                                                                                                                                                                                                       |
| `BACKUP_GPG_PUBLIC_KEY`, `BACKUP_GPG_RECIPIENT`, `BACKUP_REMOTE`, `RCLONE_CONFIG_OFFSITE_*` | backup                      | the key and fingerprint no, the rest yes | `sync: false`; **FOUNDER** (§11); `RCLONE_CONFIG_OFFSITE_TYPE=s3` is a plain value                                                                                                                                                                                              |
| `LEVYRAIL_CRED_<REF>`, `ANTHROPIC_API_KEY`                                                  | worker                      | yes                                      | `sync: false`; internal demo only                                                                                                                                                                                                                                               |
| `LEVYRAIL_APP_ORIGIN`, `LEVYRAIL_EMAIL_FROM`                                                | api                         | no                                       | `sync: false`: they differ per stack (the domain); not read while sign-up is off                                                                                                                                                                                                |
| `LEVYRAIL_EMAIL_PROVIDER`                                                                   | api                         | no                                       | **not in `render.yaml`**: the founder adds `resend` by hand, then sets `LEVYRAIL_SIGNUPS_ENABLED=true` by hand (ADR-005 §8 item 6; founder checklist step E)                                                                                                                    |
| `VITE_TURNSTILE_SITE_KEY` (ADR-005 §2.13)                                                   | web build                   | no                                       | **not in `render.yaml`**: entered by hand on `levyrail-web`, read at build time                                                                                                                                                                                                 |
| `LEVYRAIL_TRUSTED_PROXY_HOPS`                                                               | api                         | no                                       | measured on staging (§8 check W); `0` until measured (fail safe: socket address)                                                                                                                                                                                                |
| `LEVYRAIL_DB_POOL_MAX`                                                                      | api, worker                 | no                                       | see §10                                                                                                                                                                                                                                                                         |
| `LEVYRAIL_MAX_IN_FLIGHT` (ADR-005 §16)                                                      | api                         | no                                       | not set: default `200` (10 to 5000); over it the API answers 503 with `Retry-After: 1`                                                                                                                                                                                          |
| `LEVYRAIL_OWNER_USER_ID` (ADR-005 §18)                                                      | api                         | no                                       | not set: the owner's page of totals does not exist (every request to `/v1/owner/*` is the router's own 404). The id of the one account that may read it (a UUID); a wrong value is refused at start-up with one line that names the variable                                    |
| `LEVYRAIL_OWNER_TOTP_SECRET` (ADR-005 §18)                                                  | api                         | yes                                      | not set: as above. Base32, at least 160 bits (`openssl rand 20 \| base32`); the second step of the page is a 6-digit code made from it                                                                                                                                          |
| `LEVYRAIL_OWNER_DATABASE_URL` (ADR-005 §18)                                                 | api                         | yes                                      | not set: as above. The login of the one role that may call the totals function, never the runtime login; one connection, 3 s statement limit                                                                                                                                    |
| `LEVYRAIL_OWNER_READ_RUNTIME_ROLE_PASSWORD` (ADR-005 §18)                                   | migrate                     | yes                                      | not set: the job makes no login for the owner's page; once made, keep it set (`roles-report` refuses an unexpected member). 24 to 256 printable ASCII characters, its own value; the job makes `levyrail_owner_read_runtime` with it, the user of `LEVYRAIL_OWNER_DATABASE_URL` |
| `LEVYRAIL_PUBLIC_CHECK` (ADR-038 §2.1)                                                      | api                         | no                                       | not set or any value but the exact `on`: off. Off, asking a check (`POST /public/checks`) is the router's own 404 and nothing is written; the asker's read and withdrawal keep working. Do not turn it on before F14-1 is measured and fixed                                    |
| `LEVYRAIL_FREE_DAILY_ACTIONS`, `LEVYRAIL_FREE_MAX_KEYS`, `LEVYRAIL_SIGNUPS_PER_IP_DAY`      | api                         | no                                       | launch values `100`, `10`, `3` (ADR-005 defaults 100, 10, 5; the maintainer's launch values of 25/12); one-line edit                                                                                                                                                            |
| `LEVYRAIL_FREE_BUDGET_MICROS`, `LEVYRAIL_RL_VERIFY_IP_PER_HOUR`                             | api                         | no                                       | not set: ADR-005 defaults `5000000` (bigint, micro-units) and `30` (#512)                                                                                                                                                                                                       |
| `LEVYRAIL_MODEL_ID`, `LEVYRAIL_GEN_*`, `LEVYRAIL_COST_CURRENCY`, worker timings             | as LEV-005 §1.4             | no                                       | as in LEV-005 §1.4                                                                                                                                                                                                                                                              |

**The sign-in code switch (ADR-005b):** `LEVYRAIL_SIGNIN_CODE_ENABLED` (api, not a secret) is `false` when unset and is not in `render.yaml`: the six-digit code in the sign-in e-mail and `POST /v1/auth/sign-in-code/verify` exist together or not at all. It is set to `true` by hand only after the sign-in page has its code field (the web build flag `VITE_LEVYRAIL_SIGNIN_CODE=1` goes with it); any other value stops the start-up.

**The worker's login (ADR-015 §2.4):** in the table, `DATABASE_URL` is the API's runtime login `levyrail_runtime`. The worker uses its
own login `levyrail_worker_runtime` from migration 0107, with a third password, `LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD` on
`levyrail-migrate` (different from the runtime, auth and owner passwords; required from 0107, the job stops without it). The API
never gets the worker login (`docs/runbook/worker-db-login.md`).

**Never in `render.yaml`:** `LEVYRAIL_DEV_PRIVATE_HOSTS`, `NODE_EXTRA_CA_CERTS`,
`ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, `LEVYRAIL_HUMAN_CHECK=fake`,
`LEVYRAIL_EMAIL_PROVIDER=console|fake|outbox`, `LEVYRAIL_E2E_SECRET`.

**Sign-up, as the code is on `main` (issue #330; ADR-005 §2.13, §7 item 12, §8).**
`LEVYRAIL_SIGNUPS_ENABLED` has three values (ADR-005 §14): `true`, `false` (no sign-in at all, as described next) and `existing` (sign-in fully configured as for `true`, but an address with no account gets none: the verify route answers `503`).
`render.yaml` sets `LEVYRAIL_SIGNUPS_ENABLED=false`: the API then needs no e-mail provider, human
check, origin or auth pool, and `DATABASE_URL_AUTH` is not read. What each stack needs to switch it
on (`DATABASE_URL_AUTH`, `LEVYRAIL_APP_ORIGIN`, `LEVYRAIL_TURNSTILE_SECRET`,
`LEVYRAIL_RESEND_API_KEY` and `LEVYRAIL_EMAIL_FROM` are declared `sync: false` on the api and
`LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD` on `levyrail-migrate`, so Render asks for them when the
Blueprint is created; everything else in the table is entered by hand in the dashboard; a save
restarts the service):

| Stack                                 | `LEVYRAIL_ENV` | Variables on the api                                                                                                                                                                                               | Also                                                                                                                              |
| ------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Staging that runs the end-to-end test | `staging`      | `LEVYRAIL_SIGNUPS_ENABLED=true`, `LEVYRAIL_EMAIL_PROVIDER=outbox`, `LEVYRAIL_E2E_SECRET` (32 bytes or more, its own value), `LEVYRAIL_HUMAN_CHECK=fake`, `LEVYRAIL_APP_ORIGIN` (https origin), `DATABASE_URL_AUTH` | `LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD` on `levyrail-migrate`, then one release run; **one** api instance (the outbox is in memory) |
| Production                            | `production`   | `LEVYRAIL_SIGNUPS_ENABLED=true`, `LEVYRAIL_EMAIL_PROVIDER=resend`, `LEVYRAIL_RESEND_API_KEY`, `LEVYRAIL_EMAIL_FROM`, `LEVYRAIL_TURNSTILE_SECRET`, `LEVYRAIL_APP_ORIGIN`, `DATABASE_URL_AUTH`                       | the same password on `levyrail-migrate`; the public Turnstile key at the **build** of `levyrail-web` (`VITE_TURNSTILE_SITE_KEY`)  |

**The real sender is `resend`** (ADR-005 §8 item 6): the code also knows `fake`, `console` and
`outbox`, and production refuses all three. The API refuses to start in production when
`LEVYRAIL_E2E_SECRET` is present at all, also empty. The production variables are declared in
`render.yaml` as `sync: false`, with a blueprint test (`infra/test/render-signin.test.ts`); the
provider's name and the switch are the founder's two hand edits. Static-site headers: CSP allowing scripts and frames only
from `'self'` and `https://challenges.cloudflare.com`, `frame-ancestors 'none'`,
`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` (the sign-in token is in a
fragment, ADR-005 §2.1).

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
  evaluates the rules; exit code 1 when a rule is breached, printing only rule ids and fixed
  messages (no tenant data, no URL with secrets). `LEVYRAIL_PROBE_API_URL` is an origin only.
  **Pinned signing keys (R9-9, optional):** when `LEVYRAIL_PROBE_PINNED_KIDS` is set on the probe
  (comma-separated `kid:x` pairs, `x` being the `x` of the key list, base64url; not a secret), the run
  also reads `/.well-known/levyrail-receipt-keys.json` and is red (`receipt_keys_unpinned`) when the
  list holds a key that is not pinned (a pinned kid with another `x` counts), is empty, or cannot be
  read. **Pin every key ever published for the issuer, retired and revoked ones too, and never remove
  one**: they stay listed for ever. A pinned key that is not listed yet is no alarm, so a new key is
  pinned first and added after (`docs/runbook/receipt-signing-keys.md` §3 and §4). Unset: the check is
  off and the output is unchanged; set, the "ok" line says "pinned signing keys checked". Nothing of a
  key is printed.
- **Now:** API answers `200` within 2 s; the worker heartbeat in `/ready`
  (`worker.heartbeat_age_ms`, LEV-005 §1.6) is no older than 2 minutes. The worker beats before each
  claim and a claimed batch may run for a whole 60 s lease, so a threshold of three polls (3 s)
  would alert on a healthy, busy worker. A healthy run prints which rules are **not watched**
  (`probe ok (5 rules checked; NOT watched, …)`), so that "ok" is never read as full coverage;
  `rules.json` is validated at every run (known operator, boolean `enabled`, an enabled rule only on
  what the probe can observe) and a bad file fails the run.
  `/health` counts only with the API's own body `{"status":"ok"}` (a 200 page of a proxy or of a
  suspended service is a breach). A breach is looked at once more 10 s later (both requests are
  read-only) and only a breach seen twice fails the run, so a restart during a deploy does not page.
  Every breached enabled rule fails the run whatever its `severity`: Render notifies on a failed
  run, never on a printed line, so `severity` only tells the reader how urgent the line is. Limit:
  a worker down for less than 2 minutes is not caught by this probe (the threshold is above the
  60 s lease on purpose). The retry also means a service that fails about every other look can
  pass a run; the cron's 5-minute rhythm is what catches a persistent fault.
- **Not yet possible without code in another area** (rules exist with `enabled: false` and a
  `needs:` field; each has an issue):
  - 5xx rate of real traffic: **the API side exists** (issue #302). `GET /ready` carries the header
    `Levyrail-Errors-5m: <whole number>` on every answer (200 and 503): the **unexpected** server
    errors this process answered in the current minute and the five before it (six slots, so the
    five minutes between two runs of the probe are always covered). Counted: a status of 500 or
    more that is not 503, and a request that ran out of its time budget. Not counted: a 503 a
    route sends on purpose (sign-up switched off, `kill_switch_busy`, the role gate at start-up,
    `/ready` itself): anyone could raise the number with those, and a database that is down is the
    rule `api_ready`'s. An in-process ring: no path, tenant or request is stored; per instance (one
    instance in the beta), and it starts at 0 after a restart. A header, not a body field: the
    body of `/ready` stays what its tests pin. **The probe reads it** (source
    `api.counters.http_5xx_5m`) and the rule `api_5xx_rate` is **enabled**: more than 5 in the
    window fails the run. The value counts only when it is digits alone (a whole number, at most 15
    digits); a missing header, any other text or no answer from `/ready` is unusable and the rule
    fails closed, like every other rule. Limits: a restart sets the count to 0, so errors just
    before a crash are seen only if a run fell in between (the crash itself is `api_ready`); with
    more than one instance the probe sees the instance that answered; the second look of a
    breach (10 s later) can fall in the next minute, where the oldest slot has left the window, so
    a count just above the threshold whose errors sit in that slot may not be confirmed;
  - **Refused sign-in codes (ADR-005b §8, #2235):** the API counts the six-digit codes it refused
    in the last hour (a ring of sixty-one one-minute slots, per process, nothing stored but the
    number) and shows it on `/ready` in the header `Levyrail-Signin-Code-Wrong-1h`, next to the 5xx
    count. The probe reads it (source `api.counters.signin_code_wrong_1h`) and the rule
    `signin_code_wrong_1h` (warning) fails the run above 100 in an hour; a missing or garbled header
    fails closed. It is 0 until the sign-in code route is switched on. Because the probe reads the
    header, a probe of this version needs an API of this version: roll both back together.
  - verifier queue age and number of `UNKNOWN` outcomes, and reserved/metered cost against budgets
    → C1 `need-migration`: `ops_snapshot()` returning aggregates only (no tenant data), executable
    by one new login role `levyrail_ops` (ADR-005a pattern);
  - provider spend → the founder sets a monthly spend limit in the Anthropic console (the only
    cap that does not depend on our code).

## 7. Release and rollback by SHA

Numbered, in this order, every release:

1. CI is green on a `main` SHA.
2. Put `levyrail-migrate` (a cron job) on that SHA by Branch (`release-<first 8 characters>` at the SHA,
   set as the service's Branch, then Deploy latest commit; never while the Branch is `main`), then Trigger Run. Read its one-line result (`migrated: last migration <hash>; runtime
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

**The job compares the whole migration history (issue #285).** drizzle's migrator applies only the
files later than the newest recorded row, so a file of the build that was never applied is skipped
silently. The job therefore fails, with a fixed message that carries no hash:

- before migrating and after: when the database records a migration that the build does not have
  and that is **not later** than the build's newest file (another history; nothing is applied on
  top of it);
- after migrating: when a migration file of the build is not recorded.

Rows later than the build's newest file are a newer build's and are accepted: that is the rollback
above. Two limits. A recorded row without a time is refused as another history. And "later" is the
journal's time (`when`), not the file's number: a rollback to a build is refused when a newer build
added a migration whose journal time is **earlier** than that build's newest file (in the journal on
`main`, 0023 is earlier than 0022, so a build that ends at 0022 cannot be rolled back to); journal
times must rise with the numbers from here on. (`apps/migrate/src/history.ts`.)

**Known blocker (issue #273, PR #279 of C2):** `/ready` returns `503 schema` unless the database's
newest migration **equals** the build's, so an older build never becomes healthy after a newer
migration ran, and Render cancels its deploy. PR #279 makes it ready when the database is at or
**ahead of** the build. Until it is merged, a rollback is only possible before the next migration is
applied.

## 8. Release checks on the deployed stack (ADR-003, ADR-005a)

Scripts under `infra/checks/`, each prints one result line and exits non-zero on failure; the
runbook records SHA, date and result for each:

1. **Roles.** Owner/runtime split exists; `levyrail_runtime` member of `levyrail_app` only;
   `levyrail_auth_runtime` member of `levyrail_auth` only; none owns an object, none has
   `BYPASSRLS`, `SUPERUSER`, `CREATEROLE`; `has_function_privilege` true/false per ADR-005a §2.5;
   no `CONNECT` granted by name; `TEMPORARY` revoked from `PUBLIC` (issue #212).
   Both login roles carry `idle_in_transaction_session_timeout = 15s` and
   `transaction_timeout = 60s` as role defaults for all databases (issue #435): the job sets them and
   refuses a release where either is missing or different. Both are `USERSET`: a session can raise
   its own limit, so this ends a forgotten transaction (which would hold the lock the kill switch
   waits on), not code that acts on purpose. A value a client sends at connect time overrides the
   role default: the API pools send their own idle limit, 2 x the request budget and **never more
   than the roles' 15 s** (issue #458; `IDLE_IN_TRANSACTION_MAX_MS` in `apps/api/src/main.ts`, compared
   with the job's value by `infra/test/api-idle-limit.test.ts`), so 15 s is the longest an idle
   transaction of the API or the worker lives and `transaction_timeout = 60s` is the ceiling of both.
   A connection URL that carries `statement_timeout`, `lock_timeout` or
   `idle_in_transaction_session_timeout` as a parameter would replace the pool's value: the API
   refuses to start on such a `DATABASE_URL` or `DATABASE_URL_AUTH`.
   The API and the worker also end, on their own side, a connection in use on which nothing moves:
   the API after the longest of its statement, lock and idle limits (the kill switch wait too) plus 2 s, the
   worker after 90 s. It matters only when the path to the database goes silent without closing.
2. **RLS with two tenants** on the deployed database through the runtime role (smoke derived from
   `tests/critical`, throwaway orgs removed after).
3. **PITR restore drill** + `verify-restore.sh`, with the measured time.
4. **Outbound HTTPS** from the worker to the demo WordPress sites and the model provider, default
   certificate verification.
5. **Logs without customer content**: the demo run is made with sentinel strings; the exported
   logs are searched for them (`infra/checks/log-scan.sh`).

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
