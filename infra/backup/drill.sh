#!/usr/bin/env bash
# The restore drill in one command (docs/lev-005/deploy-spec.md §5, ADR-003 check 3): back up the
# database PGDATABASE, restore the archive into a throw-away database on the same cluster, and let
# verify-restore.sh compare migration hashes, RLS flags, append-only triggers and row counts with
# the source. Stop writes to the source first (verify-restore.sh explains why). Prints the measured
# times, which go into the release evidence. Needs the same variables as backup.sh (BACKUP_GPG_RECIPIENT,
# or BACKUP_ALLOW_PLAINTEXT=1 for disposable data) and the libpq PG* variables, with a role that may
# create databases for the scratch restore.
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
: "${PGDATABASE:?Set PGDATABASE to the quiesced source database}"

t0=$(date +%s)
backup=$("$here/backup.sh")
t1=$(date +%s)
"$here/verify-restore.sh" "$backup"
t2=$(date +%s)
printf 'drill ok: backup %s s, restore and verify %s s, archive %s bytes, %s\n' \
  "$((t1 - t0))" "$((t2 - t1))" "$(stat -c %s -- "$backup")" "$(basename -- "$backup")"
