# Restore drill, local, 30/11/2026 (C7; deploy spec §5, ADR-003 check 3)

What was run, on which stack, and what it showed. It is **not** ADR-003 check 3: that check is the
same drill on the deployed staging database (a point-in-time restore of the managed database plus
`verify-restore.sh`, with the restore time measured there). This one proves the scripts work.

|              |                                                                                                                                                                                                                                        |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Date         | 30/11/2026, about 00:41 UTC                                                                                                                                                                                                            |
| Code         | branch `claude/c7-lev-005-backup-drill` (the PR that adds `infra/backup/drill.sh` and the `verify-restore.sh` fix) and the PR after it, which adds the nightly job `daily.sh`)                                                         |
| Server       | PostgreSQL **16.15** on the author's machine, **not 17**: the container cannot run a PostgreSQL 17 server (it refuses to run as root) and `pg_dump` must match the server's major version. The drill must be repeated on 17 on staging |
| Client tools | `pg_dump` and `psql` 16.15, `gpg` 2.4.4                                                                                                                                                                                                |
| Source       | a database migrated by the migration job (`apps/migrate`, last migration `8b562fd1…a8b8`, all tables, RLS and append-only triggers), plus two organisations                                                                            |
| Command      | `PGDATABASE=drill_rec BACKUP_GPG_RECIPIENT=<fingerprint> infra/backup/drill.sh` (encrypted to a throw-away key; `GNUPGHOME` held the private key, as the recovery environment would)                                                   |

Output:

```
Restored into new database levyrail_verify_owtjoaqfag
Applied migration timestamps and hashes match the repository journal
RLS flags, append-only triggers and per-table row counts match the source
drill ok: backup 1 s, restore and verify 1 s, archive 59343 bytes, levyrail-20261130T004059Z-lgDfA0jq.dump.gpg
```

The scratch database was dropped by the script. Times are for an almost empty database and say
nothing about production sizes; the real figure is measured on staging.

## What the drill found

`verify-restore.sh` failed on this repository's own migration journal. It compared the applied
migrations ordered by `created_at` with the journal in file order, and the journal has an entry
whose timestamp is earlier than the one before it (`1795769527516` listed before `1795733887037`).
Drizzle applies migrations in journal order and numbers them as it goes (`id`), so the comparison
is now in `id` order. The script had never been run against the real journal, so check 3 of
ADR-003 would have failed on the first staging attempt. Red before, green after:
`infra/test/drill.test.ts` ("backs up, restores into a scratch database and verifies").

## Also covered by tests (real PostgreSQL, real gpg; `infra/test/backup.test.ts`, `drill.test.ts`)

- the nightly job (`daily.sh`) uploads an encrypted dump and its checksum; only the private key
  restores it, and `restore.sh` brings the rows back from the remote copy;
- retention keeps 14 daily and 8 weekly copies, both files of each, and never prunes the new one;
- a failed upload, or a copy that is not on the remote after the upload, fails the run before
  anything is deleted;
- a source that changed after the backup, and a corrupted archive, fail verification and restore.

## Not covered here

- the real `rclone` and a real bucket (the tests use a stand-in that implements the four commands
  the job uses): first staging run, runbook step;
- PostgreSQL 17 and the backup image build (no Docker daemon in this environment);
- restoring the managed database's own point-in-time backup (check 3 proper).
