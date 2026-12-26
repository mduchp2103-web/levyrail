# After a bad day: restoring the database and bringing the services back

Written for the maintainer, as numbered steps (R12/W6, F16-45 and F16-46; owner C2). It has **not** been
run on Render: the names of Render's own pages below are the ones the Dashboard had when this was
written. **If a button is not where this page says, stop and say so on the private tracker (#5); do not
guess.** The commands that restore a file are in [infra/RUNBOOK.md](../../infra/RUNBOOK.md) ("Restore and roles").

**A restore is decided on #5, never alone.** Two things are true after any restore:

- Everything written after the backup is gone. Actions that were **approved or sent** after it are
  unknown to the restored database. **Never send them again by hand** (hard rule 5: an action whose
  outcome is unknown is checked by a read, or left for a person; it is never replayed).
- Receipts, signing keys and anchors already published outside the database stay as they are. Say so
  on #5 if a receipt someone holds is newer than the backup.

## 1. Stop what writes or sends (nothing may run from two databases)

1. Render → `levyrail-worker` → **⋯** → **Suspend Service**. This first: the worker sends e-mails,
   webhooks and signs receipts.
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
four group roles **must exist before the restore** (`levyrail_app`, `levyrail_auth`, `levyrail_worker`,
`levyrail_ops`, each `NOLOGIN NOSUPERUSER NOBYPASSRLS`; the text is in the runbook); the restore script
names a missing one and stops without leaving a half-made database.

## 4. Point the services at it

The three login roles (`levyrail_runtime`, `levyrail_auth_runtime`, `levyrail_worker_runtime`) are **not**
in the restored data. Do not type their passwords again by hand: the migration job makes them.

1. `levyrail-migrate` → **Environment** → set `MIGRATION_DATABASE_URL` to the **owner's** connection
   string of the new database (the internal one). Save.
2. `levyrail-migrate` → **Trigger Run** **once**. **Right:** green, and its last line names the last
   migration of the release that is running. **Wrong:** red → stop, copy the lines to #5, do not run again.
3. In `render.yaml`, `levyrail-backup` and `levyrail-migrate` take the host, user and password from the
   database `levyrail-db` itself; the API and the worker do **not**: their `DATABASE_URL` (and the API's
   `DATABASE_URL_AUTH`) are typed by hand with the old host in them. For each of `levyrail-api` and
   `levyrail-worker`: Environment → change **only the host part** of those values to the new internal
   host, keep the user and the password → Save.
4. If the restore was a Render recovery that **replaced** the name `levyrail-db`, nothing else changes. If
   it made a **new name**, `levyrail-backup` and `levyrail-migrate` still point at the old one:
   change their `PG*` and `MIGRATION_DATABASE_URL` values the same way, or the next night's backup
   saves the wrong database. Check this one on #5 before you leave.

## 5. Look before you resume

1. On #5, ask C1 for the read-only counts: the newest action and receipt times in the restored
   database, and the number of actions in the states `approved`, `dispatching` or `unknown`. Compare with
   the time of the backup. **Anything approved or sent after the backup is not in the data: it stays
   as it is.**
2. `levyrail-api` → **Resume Service**. **Right:** `/ready` says `"status":"ready"` and its header is
   `levyrail-env: production`.
3. Open `https://app.levyrail.com`, sign in. **Right:** your account and workspaces are there.
4. Only now `levyrail-worker` → **Resume Service**. **Right:** its log has no line starting
   `ConfigError:`, and `/ready` shows `worker.heartbeat_age_ms` under 60000 within two minutes.
5. `levyrail-mcp` → **Resume Service**.
6. Write on #5: the time of the backup, the time of the restore, what was lost, and every action
   someone must check by hand.
