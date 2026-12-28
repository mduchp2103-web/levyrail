# After a bad day: restoring the database and bringing the services back

Written for the maintainer, as numbered steps (R12/W6, F16-45 and F16-46; owner C2). It has **not** been
run on Render: the names of Render's own pages below are the ones the Dashboard had when this was
written. **If a button is not where this page says, stop and say so on the private tracker (#5); do not
guess.** The commands that restore a file are in [infra/RUNBOOK.md](../../infra/RUNBOOK.md) ("Restore and roles").

**A restore is decided on #5, never alone.** Two things are true after any restore:

- Everything written after the backup is gone. Actions that were **approved or sent** after it are
  unknown to the restored database. **Never send them again, by hand or by the worker** (hard rule 5: an action whose
  outcome is unknown is checked by a read, or left for a person; it is never replayed). Step 5 is what
  keeps the worker from doing it.
- Receipts, signing keys and anchors already published outside the database stay as they are. Say so
  on #5 if a receipt someone holds is newer than the backup.

## 1. Stop what writes or sends (nothing may run from two databases)

1. Render → `levyrail-worker` → **⋯** → **Suspend Service**. This first: the worker sends e-mails,
   webhooks and signs receipts. It also stays suspended
   until §5 is done, so that it cannot send again what was sent after the backup.
2. The same for `levyrail-api`. People see an error page meanwhile; that is intended.
3. The same for `levyrail-mcp`. The cron jobs `levyrail-migrate`, `levyrail-backup` and `levyrail-probe`
   run only when scheduled or triggered: check that none is running now, and do not trigger any.
4. Write down the time (UTC) and, from #5, the time of the backup you will restore.

## 2. Choose the source of the restore (on #5)

- **Render's point-in-time recovery** (kept for three days): Render → `levyrail-db` → the recovery page.
  It makes a **new** database instance; the old one is kept. Good for "an hour ago".
- **The encrypted nightly file** (kept 14 daily and 8 weekly copies; the bucket of `levyrail-backup`;
  and the one taken by hand right before a migration, step 1.2c of the deploy guide): needs the **private**
  key, which lives only in the recovery environment. Good for "last week".
- If neither is possible, or you are not sure which is right: **stop here and tell #5.**

## 3. Restore into a new database

Render's recovery: follow its page until it says the new instance is _Available_, then go to step 4.

The file: in the recovery environment, following [infra/RUNBOOK.md](../../infra/RUNBOOK.md): the
five group roles **must exist before the restore** (`levyrail_app`, `levyrail_auth`, `levyrail_worker`,
`levyrail_ops`, `levyrail_owner_read`, each `NOLOGIN NOSUPERUSER NOBYPASSRLS`; the text is in the runbook); the restore script
names a missing one and stops without leaving a half-made database.

After the file is restored, as the database owner: `GRANT CONNECT ON DATABASE <new name> TO PUBLIC;`
(`restore.sh` takes `CONNECT` away from `PUBLIC`; every new database has it). Without it no service can
connect: "User does not have CONNECT privilege". Do **not** grant `CONNECT` to the login roles one by
one: the next run of `levyrail-migrate` then stops with "runtime role … has direct privileges". The
database is reachable only inside Render, and the row rules do not change. (Render's recovery does not use
`restore.sh`; this step is for the file only.)

## 4. Point the services at it

The login roles (`levyrail_runtime`, `levyrail_auth_runtime`, `levyrail_worker_runtime` and, once it was
made, `levyrail_owner_read_runtime`) are **not** in the restored data. Do not type their passwords again by hand: the migration job makes them.

1. `levyrail-migrate` → **Environment** → set `MIGRATION_DATABASE_URL` to the **owner's** connection
   string of the new database (the internal one). Save.
2. `levyrail-migrate` → **Trigger Run** **once**. **Right:** green, and its last line names the last
   migration of the release that is running. **Wrong:** red → stop, copy the lines to #5, do not run again.
   (After a restore from the file, the `CONNECT` line of §3 comes first.)
3. In `render.yaml`, `levyrail-backup` and `levyrail-migrate` take the host, user and password from the
   database `levyrail-db` itself; the API and the worker do **not**: their `DATABASE_URL` (and the API's
   `DATABASE_URL_AUTH`, and `LEVYRAIL_OWNER_DATABASE_URL` when it is set) are typed by hand with the old host in them. For each of `levyrail-api` and
   `levyrail-worker`: Environment → change **only the host part** of those values to the new internal
   host, keep the user and the password → Save.
   **Right:** after the Save, the service restarts; `/ready` of the API (and the worker's log line at start) is
   green, and the newest action time that C1 reads in §5.1 is the restored one. **Wrong:** a service that cannot
   connect, or one that shows a newer time than the backup: it is still on the old database, and the old
   database may still be writing: stop and tell #5.
4. If the restore was a Render recovery that **replaced** the name `levyrail-db`, nothing else changes. If
   it made a **new name**, `levyrail-backup` and `levyrail-migrate` still point at the old one:
   change their `PG*` and `MIGRATION_DATABASE_URL` values the same way, or the next night's backup
   saves the wrong database. Check this one on #5 before you leave.

## 5. Look before you resume

**The worker stays suspended until step 6.** An action that was approved, queued or being sent at the time of
the backup, and was sent **after** it, reads in the restored database as still to send, with its job back.
A running worker would claim that job and send the call a second time. That is the replay that hard rule 5
forbids. So the order is: the switch, then C1's move, then the worker.

1. On #5, ask C1 for the read-only counts: the newest action and receipt times in the restored
   database, and the number of actions in the states `approved`, `queued`, `dispatching` or `unknown`.
   Compare with the time of the backup.
2. On #5, ask C1 to turn the **global kill switch** on (the operator function `set_global_kill_switch`,
   ADR-008 §2.5). While it is on, the worker does not claim dispatch jobs (ADR-008: managed dispatch stops
   within one poll and the action stays `QUEUED`). Its state in the restored database is the state at the
   backup time, so do not assume it is on.
3. C1 settles every action that was past approval at the backup time and could have been sent after it,
   and says so on #5 with the count. An action that was `DISPATCHING` (the call may have gone out) moves
   to `UNKNOWN`, for read-only reconciliation or manual review. An action that was still `QUEUED` cannot
   move to `UNKNOWN` (the database refuses it): C1 cancels it (execution `NOT_STARTED`, authorization
   `CANCELLED`, its job cancelled). An approved action that is not queued yet (`AUTHORIZED`, `NOT_STARTED`;
   mostly a delegated one) is past approval too, and its agent could ask for a new token once the switch is
   off: it is cancelled and listed the same way. A cancelled action may still have been sent after the backup, so C1
   lists each one on #5 and checks its target by a read; one that was sent is written down for step 9.
   Only a **managed** `DISPATCHING` action can be moved to `UNKNOWN` by hand. A delegated one leaves that
   state by the expiry of its token or by its report, the database refuses anything else, and Levyrail sends
   nothing for it: leave it.
   C1 writes the statements and tries them once on a copy first. Webhooks, mails, chat messages and anchor sends that were waiting at the backup are settled as step 6 says. **Do not
   continue before that line.** If C1 says the switch does not stop already queued jobs, keep the worker
   suspended until the settling is done.
4. `levyrail-api` → **Resume Service**. **Right:** `/ready` says `"status":"ready"` and its header is
   `levyrail-env: production`.
5. Open `https://app.levyrail.com`, sign in. **Right:** your account and workspaces are there.
6. Only now `levyrail-worker` → **Resume Service**. **Right:** its log has no line starting
   `ConfigError:`, and `/ready` shows `worker.heartbeat_age_ms` under 60000 within two minutes. With the
   switch on, no post is written. **The switch stops the dispatch of posts only.** Webhooks, mails, chat
   messages and on-chain anchor sends that were still waiting at the backup run when the worker runs, and
   one of them may already have gone out after the backup (an anchor sent twice is a second transaction).
   So before this step C1 closes those rows and jobs for manual review, as for an action in `UNKNOWN`
   (hard rule 5: nothing whose outcome is unknown is sent again by itself), and says so on #5 with the
   count. An exception is decided on #5, not here.

   **What was made and sent after the backup has no row in the restored database,** so nothing can be closed,
   and the worker makes it again. Two groups: (a) an **on-chain anchor**: the build job finds a day without a
   batch, builds it and sends a second transaction (and asks for a second timestamp where one is
   configured); (b) the **weekly report mail**: queued again for the same week if the worker runs between
   Monday 07:00 and Wednesday 07:00 UTC, because the key that allows one row a week went with the restore.
   So, before this step: take `LEVYRAIL_ANCHOR_CHAINS` off `levyrail-worker` (with no chain it runs no
   anchor pass) until the chain has been read for batches sent after the backup; and between Monday 07:00
   and Wednesday 07:00 UTC resume the worker only when #5 has decided about the weekly mail.

7. `levyrail-mcp` → **Resume Service**.
8. When C1 has read the actions in `UNKNOWN` and the maintainer agrees on #5, C1 turns the switch off.
9. Write on #5: the time of the backup, the time of the restore, what was lost, and every action
   someone must check by hand.

## 6. If the Render account itself is lost or taken (R9-6)

`render.yaml` does not bring a service back on its own. A Blueprint Sync is never run (services deploy only by
"Deploy a specific commit"), and a good part of the settings was **typed by hand** in Render and exists in no file
of the repository. After a lost account, those values come only from the password manager, so keep one line per
name there, with the value, and check once a month that the list below is still complete.

**Only in Render (not in `render.yaml`).** The names, never the values:

- `levyrail-api`: `DATABASE_URL`, `DATABASE_URL_AUTH`, `LEVYRAIL_OWNER_DATABASE_URL` (when set),
  `LEVYRAIL_API_KEY_PEPPER`, `LEVYRAIL_SESSION_SECRET`, `LEVYRAIL_IP_HASH_KEY`, `LEVYRAIL_CONNECTOR_SECRET_KEY` and its
  id `LEVYRAIL_CONNECTOR_SECRET_KEY_ID`, `LEVYRAIL_PII_KEK`, `LEVYRAIL_VERIFY_HASH_KEY`, `LEVYRAIL_TOKEN_KEYS` and
  `LEVYRAIL_TOKEN_ACTIVE_KID`, `LEVYRAIL_EMAIL_PROVIDER` (with `LEVYRAIL_RESEND_API_KEY` and `LEVYRAIL_EMAIL_FROM`),
  `LEVYRAIL_TURNSTILE_SECRET`, `LEVYRAIL_APP_ORIGIN`, `LEVYRAIL_RECEIPT_ISSUER`, the two forward secrets
  (`LEVYRAIL_WEB_FORWARD_SECRET`, `LEVYRAIL_MCP_FORWARD_SECRET`), and every switch that is on (for example
  `LEVYRAIL_ENV`).
- `levyrail-worker`: the same `DATABASE_URL`, `LEVYRAIL_PII_KEK`, `LEVYRAIL_TOKEN_KEYS`, `LEVYRAIL_TOKEN_ACTIVE_KID`,
  `LEVYRAIL_CONNECTOR_SECRET_KEY` and its id, the e-mail values, `LEVYRAIL_RECEIPT_ISSUER`, the receipt signing key
  `LEVYRAIL_RECEIPT_SIGNING_KEY` with its `LEVYRAIL_RECEIPT_SIGNING_KID`, and `LEVYRAIL_ENV`.
- `levyrail-migrate`: `MIGRATION_DATABASE_URL` and the login passwords it sets (`LEVYRAIL_RUNTIME_ROLE_PASSWORD`,
  `LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD`, `LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD` and, when the owner page is on,
  `LEVYRAIL_OWNER_READ_RUNTIME_ROLE_PASSWORD`).

A value that is **lost** cannot be read back from a service that is gone. The ones that cannot be made again
(`LEVYRAIL_CONNECTOR_SECRET_KEY`, `LEVYRAIL_PII_KEK`, `LEVYRAIL_TOKEN_KEYS`, `LEVYRAIL_RECEIPT_SIGNING_KEY`,
`LEVYRAIL_RECEIPT_ISSUER`) are the ones to keep in two places. There is no rotation of the two sealing keys yet
([pii-key.md](pii-key.md)): a lost key means the connector tokens and webhook secrets sealed under it are
re-entered by their owners.

**The backup credential can delete.** `levyrail-backup` holds the owner's connection string and an off-site
credential that can delete (`infra/backup/daily.sh` removes old copies with `rclone deletefile`). Without object
lock on the bucket, someone who takes the Render account can erase the database and its off-site copies together.
Turning on object lock (or a second copy under a credential that cannot delete) is a decision for the
maintainer; until it is made, treat the Render account's login and its second factor as the key to the backups.
