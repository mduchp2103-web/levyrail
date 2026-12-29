#!/usr/bin/env bash
# Operator command: lock or unlock one customer account (ADR-005 §2.4, docs/lev-012/spec.md §5.3).
# The lock is the operator's org kill switch on the account's org and the orgs directly under it;
# every key and session of the account then answers 403 account_locked. Unlocking restores the
# customer's own switch (migration 0045).
#
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/account-lock.sh lock|unlock ACCOUNT_ORG_ID LABEL REASON
#
# Only the database owner may run lock_account / unlock_account, so the owner URL is the only
# credential this needs. LABEL names the operator (1-200 characters), REASON says why (1-500).
# Neither is ever shown to the customer. The script prints one line per switch row it wrote:
# scope, org, state, time. No rows means the account was already in that state.
set -euo pipefail
umask 077

usage() {
  echo 'Usage: account-lock.sh lock|unlock ACCOUNT_ORG_ID OPERATOR_LABEL REASON' >&2
  echo '  needs MIGRATION_DATABASE_URL (the owner of the database) in the environment' >&2
  exit 2
}
(( $# == 4 )) || usage
action=$1
account=$2
label=$3
reason=$4
case $action in
  lock) fn=lock_account ;;
  unlock) fn=unlock_account ;;
  *) usage ;;
esac
if [[ ! $account =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
  echo 'ACCOUNT_ORG_ID must be a UUID.' >&2
  exit 2
fi
if [[ -z ${label//[[:space:]]/} || -z ${reason//[[:space:]]/} ]]; then
  echo 'OPERATOR_LABEL and REASON must not be blank.' >&2
  exit 2
fi
# LABEL and REASON are kept for good in the kill-switch rows, which an erasure does not remove: an
# e-mail address in them would outlive it (R8-4). The line does not repeat them.
if [[ $label == *@* || $label == *＠* || $reason == *@* || $reason == *＠* ]]; then
  echo 'OPERATOR_LABEL and REASON must not contain an e-mail address (no "@"); write the request number instead.' >&2
  exit 2
fi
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

# One transaction, READ COMMITTED (the functions refuse anything else). lock_timeout so an idle
# transaction of a tenant cannot hold the command, and the orgs behind it, for long (spec §5.3,
# N2). Values travel as psql variables and are quoted by psql (:'x'), never spliced into text.
out=$(psql -X -q -t -A -F ' ' --no-password -v ON_ERROR_STOP=1 \
  -v "acct=$account" -v "label=$label" -v "reason=$reason" <<SQL
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL lock_timeout = '20s';
SELECT scope, org_id, state, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  FROM public.$fn(:'acct'::uuid, :'label', :'reason') ORDER BY org_id, state;
COMMIT;
SQL
)
if [[ -z $out ]]; then
  if [[ $action == lock ]]; then
    echo 'lock: nothing to do (the account is already locked).'
  else
    echo 'unlock: nothing to do (the account is not locked).'
  fi
else
  printf '%s\n' "$out"
  echo "$action: done."
fi
