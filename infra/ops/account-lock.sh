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
if [[ -z ${MIGRATION_DATABASE_URL:-} ]]; then
  echo 'MIGRATION_DATABASE_URL (the owner of the database) is not set.' >&2
  exit 2
fi

# One transaction, READ COMMITTED (the functions refuse anything else). lock_timeout so an idle
# transaction of a tenant cannot hold the command, and the orgs behind it, for long (spec §5.3,
# N2). Values travel as psql variables and are quoted by psql (:'x'), never spliced into text.
out=$(psql -X -q -t -A -F ' ' --no-password -v ON_ERROR_STOP=1 \
  -v "acct=$account" -v "label=$label" -v "reason=$reason" \
  "$MIGRATION_DATABASE_URL" <<SQL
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
