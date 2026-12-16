#!/usr/bin/env bash
# Operator command: erase plan reservations (ADR-022 §4, "Retention and erasure"; migration 0120).
# A reservation is an e-mail address, a plan and a consent record in `plan_reservations`, a table no
# runtime role can read or write. The founder (or an operator he names) runs this on his own machine
# as the table owner. There is no public route and no button. It prints counts only, never an address.
#
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/erase-reservation.sh ADDRESS|- [--execute]
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/erase-reservation.sh --older-than-months N [--execute]
#
# * The two modes exclude each other. The first deletes every reservation of one address (all plans);
#   the second deletes the rows older than N months (1 to 120; the retention is 12, ADR-022 §4).
# * Without --execute it is a dry run: it prints how many rows the real run would delete and
#   "dry run: nothing changed". With --execute it deletes and prints how many it deleted.
# * Give "-" instead of the address to read it from standard input, so it stays out of the shell
#   history and the process list. The address is trimmed, NFC-normalised and lower-cased as
#   `reserve_plan` stored it. It travels in the environment of psql and is read inside psql
#   (\getenv): it is on no command line, and not in any output.
# * It does not touch `erase_account` data: a person's account is erased by erase-account.sh. An
#   erasure request about a person runs both (docs/runbook/erase-reservation.md).
# * Database backups keep a deleted row until their own expiry (ADR-022 §4); the privacy text says so.
set -euo pipefail
umask 077

usage() {
  cat >&2 <<'USAGE'
Usage: erase-reservation.sh ADDRESS|- [--execute]
       erase-reservation.sh --older-than-months N [--execute]
  needs MIGRATION_DATABASE_URL (the owner of the database) in the environment
USAGE
  exit 2
}

address=
months=
execute=0
mode=
while (( $# > 0 )); do
  case $1 in
    --older-than-months) (( $# >= 2 )) || usage; [[ -z $months ]] || usage; months=$2; shift 2 ;;
    --execute) (( execute == 0 )) || usage; execute=1; shift ;;
    -) [[ -z $address ]] || usage; address=-; shift ;;
    -*) usage ;;
    *) [[ -z $address ]] || usage; address=$1; shift ;;
  esac
done
if [[ -n $months && -n $address ]]; then
  echo 'erase-reservation: give an address or --older-than-months, not both.' >&2
  exit 2
fi
if [[ -n $months ]]; then
  mode=older
  if [[ ! $months =~ ^[1-9][0-9]{0,2}$ ]] || (( months > 120 )); then
    echo 'erase-reservation: --older-than-months must be a whole number from 1 to 120.' >&2
    exit 2
  fi
elif [[ -n $address ]]; then
  mode=address
  if [[ $address == - ]]; then IFS= read -r address || true; fi
  if [[ -z ${address//[[:space:]]/} ]]; then
    echo 'erase-reservation: the address is blank.' >&2
    exit 2
  fi
else
  usage
fi
if [[ -z ${MIGRATION_DATABASE_URL:-} ]]; then
  echo 'erase-reservation: MIGRATION_DATABASE_URL (the owner of the database) is not set.' >&2
  exit 2
fi

# The owner URL carries the password, so it never goes on psql's command line (any user of the
# machine can read argv with ps). Split it into the PG* environment variables libpq reads, set for
# this process only (same approach as erase-account.sh and account-lock.sh).
url_re='^postgres(ql)?://([^:@/?#]+)(:([^@/?#]*))?@([^:@/?#]+|\[[0-9a-fA-F:]+\])(:([0-9]+))?/([^?#]+)(\?sslmode=([a-z-]+))?$'
if [[ $MIGRATION_DATABASE_URL == *\\* || ! $MIGRATION_DATABASE_URL =~ $url_re ]]; then
  echo 'erase-reservation: MIGRATION_DATABASE_URL must look like postgresql://user:password@host[:port]/database[?sslmode=...].' >&2
  exit 2
fi
unpct() { printf '%b' "${1//%/\\x}"; }
host=${BASH_REMATCH[5]}
host=${host#[}
host=${host%]}
export PGUSER PGPASSWORD PGHOST PGPORT PGDATABASE PGSSLMODE
PGUSER=$(unpct "${BASH_REMATCH[2]}")
PGPASSWORD=$(unpct "${BASH_REMATCH[4]}")
PGHOST=$host
PGPORT=${BASH_REMATCH[7]:-5432}
PGDATABASE=$(unpct "${BASH_REMATCH[8]}")
# No ?sslmode= in the URL: a host on this machine keeps libpq's own default, any other host must
# use TLS (the owner password and the address travel over it).
if [[ -n ${BASH_REMATCH[10]} ]]; then
  PGSSLMODE=${BASH_REMATCH[10]}
else
  case $PGHOST in
    localhost | 127.0.0.1 | ::1) unset PGSSLMODE ;;
    *) PGSSLMODE=require ;;
  esac
fi
unset MIGRATION_DATABASE_URL

PSQL=(psql -X -q -t -A -F ' ' --no-password -v ON_ERROR_STOP=1 -v VERBOSITY=terse)
dry=true
(( execute == 1 )) && dry=false
label=dry
(( execute == 1 )) && label=execute
audit() { printf 'erase-reservation: %s mode=%s run=%s result=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$mode" "$label" "$1"; }

# One transaction, READ COMMITTED, with a lock timeout. The dry run counts the rows the delete would
# take (the same predicate); the real run deletes and counts what it deleted. The address is read by
# psql from the environment, so it is quoted by psql and never spliced into the text.
if [[ $mode == address ]]; then
  where="email = normalize(lower(btrim(:'address')), NFC)"
else
  where="created_at < pg_catalog.now() - pg_catalog.make_interval(months => :'months'::integer)"
fi
sql=$(cat <<SQL
\\getenv address RESERVATION_ADDRESS
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL lock_timeout = '20s';
WITH gone AS (
  DELETE FROM public.plan_reservations WHERE $where AND NOT :dry RETURNING 1
), would AS (
  SELECT 1 FROM public.plan_reservations WHERE $where AND :dry
)
SELECT (SELECT count(*) FROM gone) + (SELECT count(*) FROM would);
COMMIT;
SQL
)
errfile=$(mktemp)
trap 'rm -f "$errfile"' EXIT
if ! count=$(RESERVATION_ADDRESS=$address "${PSQL[@]}" -v "months=${months:-0}" -v "dry=$dry" 2>"$errfile" <<<"$sql"); then
  audit failed >&2
  echo "erase-reservation: failed: the database refused ($(head -n 1 "$errfile" | grep -Eo 'lock timeout|permission denied|does not exist|connection' | head -n 1 || true))." >&2
  exit 1
fi
count=$(printf '%s' "$count" | tr -d '[:space:]')
if [[ ! $count =~ ^[0-9]+$ ]]; then
  audit failed >&2
  echo 'erase-reservation: unexpected answer from the database.' >&2
  exit 1
fi
if (( execute == 1 )); then
  echo "deleted $count reservation row(s)."
else
  echo "would delete $count reservation row(s)."
  echo 'dry run: nothing changed.'
fi
audit ok
