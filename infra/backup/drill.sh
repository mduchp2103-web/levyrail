#!/usr/bin/env bash
# The restore drill in one command (docs/lev-005/deploy-spec.md §5, ADR-003 check 3): back up the
# database PGDATABASE, restore the archive into a throw-away database on the same cluster, and let
# verify-restore.sh compare migration hashes, RLS flags, append-only triggers and row counts with
# the source. Stop writes to the source first (verify-restore.sh explains why). Prints the measured
# times, which go into the release evidence. Needs the same variables as backup.sh (BACKUP_GPG_RECIPIENT,
# or BACKUP_ALLOW_PLAINTEXT=1 for disposable data) and the libpq PG* variables, with a role that may
# create databases for the scratch restore. The archive is made in a private temporary directory and
# removed at the end (a plaintext dump must not stay on disk); set BACKUP_DIR to keep it.
set -euo pipefail
umask 077
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
: "${PGDATABASE:?Set PGDATABASE to the quiesced source database}"
if [[ -z ${BACKUP_DIR:-} ]]; then
  BACKUP_DIR=$(mktemp -d)
  export BACKUP_DIR
  trap 'rm -rf -- "$BACKUP_DIR"' EXIT
fi

t0=$(date +%s)
backup=$("$here/backup.sh")
t1=$(date +%s)
"$here/verify-restore.sh" "$backup"
t2=$(date +%s)
printf 'drill ok: backup %s s, restore and verify %s s, archive %s bytes, %s\n' \
  "$((t1 - t0))" "$((t2 - t1))" "$(wc -c <"$backup" | tr -d '[:space:]')" "$(basename -- "$backup")"
