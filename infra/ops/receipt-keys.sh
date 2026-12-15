#!/usr/bin/env bash
# Operator command: the public side of a receipt signing key (ADR-018a §2.1, §2.6, §2.7; runbook
# docs/runbook/receipt-signing-keys.md). It writes only the public row in `receipt_signing_keys`
# through the three owner functions (migration 0114); the private key never touches this script.
#
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/receipt-keys.sh list
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/receipt-keys.sh add KID PUBLIC_KEY_HEX ISSUER [ACTIVATED_AT]
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/receipt-keys.sh retire KID
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/receipt-keys.sh revoke KID compromised|lost|other
#
# KID is lr-YYYYMM-<8 hex>, PUBLIC_KEY_HEX the raw 32-byte public key as 64 hex characters,
# ISSUER the API's public origin of that environment (https://host[:port], no path), ACTIVATED_AT
# an optional UTC time like 2026-12-20T10:00:00Z (default: now, which the database allows only for
# the first key of an issuer or when every other key of it is revoked). The database checks the
# rest (the kid must match the key, the 24-hour wait of a rotation). Only the database owner may
# run the functions, so the owner URL is the only credential this needs. No key material is read,
# printed or kept: the arguments and the output are public values.
set -euo pipefail
umask 077

usage() {
  echo 'Usage: receipt-keys.sh list' >&2
  echo '       receipt-keys.sh add KID PUBLIC_KEY_HEX ISSUER [ACTIVATED_AT]' >&2
  echo '       receipt-keys.sh retire KID' >&2
  echo '       receipt-keys.sh revoke KID compromised|lost|other' >&2
  echo '  needs MIGRATION_DATABASE_URL (the owner of the database) in the environment' >&2
  exit 2
}
(( $# >= 1 )) || usage
action=$1
kid_re='^lr-[0-9]{4}(0[1-9]|1[0-2])-[0-9a-f]{8}$'
issuer_re='^(https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*|http://(localhost|127\.0\.0\.1))(:[0-9]{1,5})?$'
case $action in
  list) (( $# == 1 )) || usage ;;
  add)
    (( $# == 4 || $# == 5 )) || usage
    [[ $2 =~ $kid_re ]] || { echo 'KID must look like lr-202612-5664c620.' >&2; exit 2; }
    [[ $3 =~ ^[0-9a-f]{64}$ ]] || { echo 'PUBLIC_KEY_HEX must be 64 lower-case hex characters (the raw 32-byte public key).' >&2; exit 2; }
    [[ $4 =~ $issuer_re ]] || { echo 'ISSUER must be an https origin (no path, no trailing slash; http://localhost only for development).' >&2; exit 2; }
    if (( $# == 5 )) && [[ ! $5 =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]; then
      echo 'ACTIVATED_AT must be a UTC time like 2026-12-20T10:00:00Z.' >&2
      exit 2
    fi
    ;;
  retire)
    (( $# == 2 )) || usage
    [[ $2 =~ $kid_re ]] || { echo 'KID must look like lr-202612-5664c620.' >&2; exit 2; }
    ;;
  revoke)
    (( $# == 3 )) || usage
    [[ $2 =~ $kid_re ]] || { echo 'KID must look like lr-202612-5664c620.' >&2; exit 2; }
    [[ $3 == compromised || $3 == lost || $3 == other ]] || { echo 'The reason must be compromised, lost or other.' >&2; exit 2; }
    ;;
  *) usage ;;
esac
if [[ -z ${MIGRATION_DATABASE_URL:-} ]]; then
  echo 'MIGRATION_DATABASE_URL (the owner of the database) is not set.' >&2
  exit 2
fi

# The owner URL carries the password, so it never goes on psql's command line (any user of the
# machine can read argv with ps). Split it into the PG* environment variables libpq reads, set for
# this process only (same approach as infra/backup/restore.sh). Only the plain form
# postgres[ql]://user:password@host[:port]/db[?sslmode=...] is accepted.
url_re='^postgres(ql)?://([^:@/?#]+)(:([^@/?#]*))?@([^:@/?#]+|\[[0-9a-fA-F:]+\])(:([0-9]+))?/([^?#]+)(\?sslmode=([a-z-]+))?$'
if [[ $MIGRATION_DATABASE_URL == *\\* || ! $MIGRATION_DATABASE_URL =~ $url_re ]]; then
  echo 'MIGRATION_DATABASE_URL must look like postgresql://user:password@host[:port]/database[?sslmode=...].' >&2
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
# use TLS (libpq's default "prefer" falls back to plain text; the owner password travels here).
# Same rule as erase-account.sh.
if [[ -n ${BASH_REMATCH[10]} ]]; then
  PGSSLMODE=${BASH_REMATCH[10]}
else
  case $PGHOST in
    localhost | 127.0.0.1 | ::1) unset PGSSLMODE ;;
    *) PGSSLMODE=require ;;
  esac
fi
unset MIGRATION_DATABASE_URL

# One transaction, READ COMMITTED. lock_timeout so a long transaction cannot hold the command
# for long. Values travel as psql variables and are quoted by psql (:'x'), never spliced into text.
cols="kid, CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN retired_at IS NOT NULL THEN 'retired' ELSE 'active' END AS status, issuer,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS created_at,
  to_char(activated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS activated_at,
  coalesce(to_char(retired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), '-') AS retired_at,
  coalesce(to_char(revoked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), '-') AS revoked_at"
case $action in
  list) call="SELECT $cols FROM public.receipt_signing_keys ORDER BY created_at, kid" ;;
  add)
    if (( $# == 5 )); then
      call="SELECT $cols FROM public.add_receipt_signing_key(:'kid', decode(:'pub', 'hex'), :'iss', :'act'::timestamptz)"
    else
      call="SELECT $cols FROM public.add_receipt_signing_key(:'kid', decode(:'pub', 'hex'), :'iss')"
    fi
    ;;
  retire) call="SELECT $cols FROM public.retire_receipt_signing_key(:'kid')" ;;
  revoke) call="SELECT $cols FROM public.revoke_receipt_signing_key(:'kid', :'reason')" ;;
esac
kid=${2:-}
pub=${3:-}
iss=${4:-}
act=${5:-}
reason=${3:-}
out=$(psql -X -q -t -A -F ' ' --no-password -v ON_ERROR_STOP=1 \
  -v "kid=$kid" -v "pub=$pub" -v "iss=$iss" -v "act=$act" -v "reason=$reason" <<SQL
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL lock_timeout = '20s';
$call;
COMMIT;
SQL
)
printf '%s\n' "$out"
case $action in
  list) ;;
  *) echo "$action: done." ;;
esac
