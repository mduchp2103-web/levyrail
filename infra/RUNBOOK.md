# PostgreSQL 17 backup and restore

## Schedule and storage

Proposed schedule is one encrypted backup every night and one immediately before
a migration. Keep 14 daily and 8 weekly copies in access-controlled off-host
storage. Store both the dump and its SHA-256 sidecar together. Run a restore
drill weekly and before relying on a new backup key or changing PostgreSQL
versions. Quiesce writes during the drill so the source row counts describe the
backed-up state.

Keep the GPG private key in the operations secret store and provision it only
to the recovery environment. The backup host needs only the trusted public key
and its full fingerprint. Never store keys, passphrases, connection credentials
or database artifacts in Git. Treat the checksum as corruption detection and
keep it in the same trusted storage as the archive.

## Nightly job on Render and the drill

On Render the nightly backup is the cron job `levyrail-backup` (image `infra/backup/Dockerfile`,
command `infra/backup/daily.sh`, 02:17 UTC). It dumps the database with the owner login, encrypts to
the **public** key in `BACKUP_GPG_PUBLIC_KEY` (the fingerprint must equal `BACKUP_GPG_RECIPIENT`; a
private key pasted by mistake is refused), copies the checksum and the archive to `BACKUP_REMOTE`
with rclone, checks that both are there by name and size, and only then prunes: 14 daily and 8 weekly
(Sundays, UTC) copies, only of its own name shape, and never when the night's copy would be pruned (a
clock that is behind). One remote path per environment (`offsite:levyrail-backups/staging`,
`…/production`): two jobs sharing a path would prune each other's copies. The remote must be a named
rclone remote; a bare path is refused. Any failure exits non-zero and Render notifies a failed cron run. Render's own daily backups
and three-day point-in-time recovery stay the first layer; this one is portable. The private key is
held in the recovery environment only.

The restore drill is one command: `PGDATABASE=<quiesced source> BACKUP_GPG_RECIPIENT=<fingerprint>
infra/backup/drill.sh` (or `BACKUP_ALLOW_PLAINTEXT=1` for disposable data). It backs up, restores into a
scratch database and compares migration history, RLS flags, append-only triggers and row counts, and
prints the measured times for the release evidence. The first local run is recorded in
`docs/lev-005/restore-drill-2026-11-30.md`.

## Backup

Use PostgreSQL 17 client tools, Bash, `sha256sum` and GPG. Set libpq connection
variables in the execution environment (`PGHOST`, `PGPORT`, `PGUSER`,
`PGDATABASE`, and `PGPASSFILE` when needed). Use an approved maintenance role
that can read every table, including rows protected by RLS. Set
`BACKUP_GPG_RECIPIENT` to the full 40-hex fingerprint of the trusted public key
(`gpg --fingerprint`; spaces and case do not matter) and run from the
repository root. The script refuses a name, an e-mail address or a short key id,
because gpg would encrypt to any key of the keyring that carries that user id,
one that somebody imported or that it fetched over the network; it also looks
in the local keyring only.

```sh
./infra/backup/backup.sh
```

The script prints the path under Git-ignored `infra/.backups/`. The archive
and its sidecar have mode 600. `BACKUP_ALLOW_PLAINTEXT=1` permits plaintext
for disposable local tests, including restore. Leave it unset for real data.

## Restore and roles

Use the checkout corresponding to the source database's applied migrations.
Connect to an isolated PostgreSQL 17 recovery cluster with a restricted network
and an approved maintenance login that can create databases and restore required
extensions. Use `PGHOST`, `PGPORT`, `PGUSER` and `PGPASSFILE` for that cluster.
The maintenance database is `postgres`. Provision the existing runtime group
before restoring to a fresh cluster.

```sql
CREATE ROLE levyrail_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE levyrail_auth NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE levyrail_worker NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE levyrail_ops NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE levyrail_owner_read NOLOGIN NOSUPERUSER NOBYPASSRLS;
```

The dump grants to all five groups, so a restore into a fresh cluster stops at the first one that is
missing (the script removes the half-made database and names the role). The login roles
(`levyrail_runtime`, `levyrail_auth_runtime`, `levyrail_worker_runtime`,
`levyrail_owner_read_runtime`) are not part of the dump: run
`levyrail-migrate` once after the restore. How the services come back is in
[docs/runbook/restore-after-incident.md](../docs/runbook/restore-after-incident.md).

Preserve any additional approved ACL roles referenced by the backup. The dump
restores object grants and revocations, including the grants to `levyrail_app`.
Objects and security-definer functions are owned by the restoring maintenance
role. Keep that login separate from runtime logins. Database-level permissions
are set separately. `restore.sh` takes `CONNECT` away from `PUBLIC`. After the restore
and before the first run of `levyrail-migrate`, give it back: `GRANT CONNECT ON DATABASE
<new name> TO PUBLIC;`, as every new database has it (F16-58). Do not grant `CONNECT` to
the login roles one by one: a direct entry on a login is what the next
run of `levyrail-migrate` refuses, and it stops with "runtime role … has direct privileges". The database is
reachable only inside the provider's network, and the row rules do not depend on `CONNECT`.
Recreate any approved database-level settings separately.

Import the recovery key into the recovery user's GPG keyring. Use a private
temporary filesystem for `TMPDIR` with room for the encrypted and decrypted
archive. Use an unused target name and keep the archive with its sidecar.

```sh
./infra/backup/restore.sh "$backup" levyrail_recovered
```

The script validates the checksum and completes decryption before creating the
database. It uses a single restore transaction and refuses existing databases.
It attempts to remove a newly created database if restoration fails.

## Verify a restore

Use Node.js in addition to the backup tools. Set `PGDATABASE` to the source
database on the same cluster as the scratch restore. Stop source writes before
taking the backup, and keep them paused through verification. A historical
backup needs a reference source at its recovery point for row-count comparison.

```sh
./infra/backup/verify-restore.sh "$backup"
```

The script creates and cleans up a disposable database. It compares the entire
applied Drizzle migration history with the repository's migration journal and
file hashes, then compares table row counts, RLS flags and append-only trigger
definitions and enabled states with the source.

If verification fails, keep the recovery database out of service. Preserve the
archive and checksum and record the failure. Check storage integrity, recipient
keys, PostgreSQL versions, required roles and migration checkout. If counts
differ, confirm the source stayed quiescent. Repeat with a new scratch database
and a known-good backup. Escalate missing protections or unexplained differences
to the database owner before restoring service.
