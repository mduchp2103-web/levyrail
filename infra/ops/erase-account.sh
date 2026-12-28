#!/usr/bin/env bash
# Operator command: erase one customer's account on request (LEV-010; docs/lev-010/spec-erasure.md §6,
# ADR-010). A wrapper over the database function erase_account() (migration 0068); the function does
# the work and refuses what must not be erased. The founder (or an operator he names) runs it on his
# own machine. There is no public route and no button.
#
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/erase-account.sh --find-email ADDRESS|-
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/erase-account.sh --person PERSON_ID --by LABEL --reason TEXT
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/erase-account.sh --person PERSON_ID --by LABEL --reason TEXT --execute
#
# * --find-email prints "person=<id> orgs=<ids>" and nothing else; the orgs are the roots of the erasure
#   set (erasure_roots, migration 0108: the orgs where the person has a user and, for a signed-up person,
#   the account org above their workspace), which are the ones to lock. Give "-" instead of the address
#   to read it from standard input, so it stays out of the shell history and the process list.
# * Without --execute it is a dry run: it prints the rows per class the real run would change and
#   "dry run: nothing changed". The account must already be locked (infra/ops/account-lock.sh lock):
#   the function refuses an unlocked account, and a dry run never locks anything.
# * Both modes first refuse a shared account (another person has a user in the erasure set) with
#   refused_shared_account, before anything is locked (R6PD-1).
# * With --execute it first locks the account (its own committed step, so a refusal afterwards leaves
#   the account locked: unlock it with account-lock.sh), then erases, then prints the rows per class
#   and the id of the erasure_requests row.
# * The e-mail address and the owner URL never go on a command line the script runs; LABEL and REASON
#   are the operator's note (1 to 200 characters, no "@": they are kept for good, so no address in
#   them) and are stored with the request, never shown to the customer. A refusal is one line,
#   "erase-account: refused: <code>", exit 3; the operator writes it
#   in the request file (the function cannot log what it rolls back).
set -euo pipefail
umask 077

usage() {
  cat >&2 <<'USAGE'
Usage: erase-account.sh --find-email ADDRESS|-
       erase-account.sh --person PERSON_ID --by OPERATOR_LABEL --reason TEXT [--execute]
  needs MIGRATION_DATABASE_URL (the owner of the database) in the environment
USAGE
  exit 2
}

uuid_re='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
mode=erase
find_email=
person=
by=
reason=
execute=0
while (( $# > 0 )); do
  case $1 in
    --find-email) (( $# >= 2 )) || usage; mode=find; find_email=$2; shift 2 ;;
    --person) (( $# >= 2 )) || usage; person=$2; shift 2 ;;
    --by) (( $# >= 2 )) || usage; by=$2; shift 2 ;;
    --reason) (( $# >= 2 )) || usage; reason=$2; shift 2 ;;
    --execute) execute=1; shift ;;
    *) usage ;;
  esac
done

if [[ $mode == find ]]; then
  [[ -z $person$by$reason ]] || usage
  (( execute == 0 )) || usage
  if [[ $find_email == - ]]; then IFS= read -r find_email || true; fi
  if [[ -z ${find_email//[[:space:]]/} ]]; then
    echo 'erase-account: the address is blank.' >&2
    exit 2
  fi
else
  [[ $person =~ $uuid_re ]] || { echo 'erase-account: --person must be a UUID.' >&2; exit 2; }
  if [[ -z ${by//[[:space:]]/} || -z ${reason//[[:space:]]/} ]]; then
    echo 'erase-account: --by and --reason must not be blank.' >&2
    exit 2
  fi
  # The same limits the database function checks (1 to 200 characters); refuse early with a clear line.
  if (( ${#by} > 200 || ${#reason} > 200 )); then
    echo 'erase-account: --by and --reason are at most 200 characters.' >&2
    exit 2
  fi
  # LABEL and REASON are kept for good with the request and its logs, which an erasure does not
  # remove: an e-mail address in them would outlive it (R8-4). The line does not repeat them.
  if [[ $by == *@* || $by == *＠* || $reason == *@* || $reason == *＠* ]]; then
    echo 'erase-account: --by and --reason must not contain an e-mail address (no "@"); write the request number in --reason.' >&2
    exit 2
  fi
fi
if [[ -z ${MIGRATION_DATABASE_URL:-} ]]; then
  echo 'erase-account: MIGRATION_DATABASE_URL (the owner of the database) is not set.' >&2
  exit 2
fi

# The owner URL carries the password, so it never goes on psql's command line (any user of the
# machine can read argv with ps). Split it into the PG* environment variables libpq reads, set for
# this process only (same approach as account-lock.sh). Only the plain form
# postgres[ql]://user:password@host[:port]/db[?sslmode=...] is accepted.
url_re='^postgres(ql)?://([^:@/?#]+)(:([^@/?#]*))?@([^:@/?#]+|\[[0-9a-fA-F:]+\])(:([0-9]+))?/([^?#]+)(\?sslmode=([a-z-]+))?$'
if [[ $MIGRATION_DATABASE_URL == *\\* || ! $MIGRATION_DATABASE_URL =~ $url_re ]]; then
  echo 'erase-account: MIGRATION_DATABASE_URL must look like postgresql://user:password@host[:port]/database[?sslmode=...].' >&2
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
# use TLS (the owner password and the customer's data travel over it).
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

if [[ $mode == find ]]; then
  # The address travels in the environment and is read inside psql (\getenv), so it is on no command line.
  out=$(ERASE_ADDRESS=$find_email "${PSQL[@]}" <<'SQL'
\getenv address ERASE_ADDRESS
SELECT 'person=' || p.id || ' orgs=' || coalesce(
         (SELECT string_agg(r.org_id::text, ',' ORDER BY r.org_id::text) FROM public.erasure_roots(p.id) r), '')
  FROM public.people p
  WHERE p.email = lower(btrim(:'address')) AND p.deleted_at IS NULL;
SQL
  ) || { echo 'erase-account: the lookup failed.' >&2; exit 1; }
  if [[ -z $out ]]; then
    echo 'erase-account: no such person.' >&2
    exit 1
  fi
  printf '%s\n' "$out"
  exit 0
fi

# The roots of the erasure set (migration 0108, erasure_roots): the orgs the person has users in and,
# for a signed-up person, the account org above their workspace. lock_account() of a root locks it and
# its children, which is exactly the set erase_account() erases.
orgs=$("${PSQL[@]}" -v "person=$person" <<'SQL'
SELECT r.org_id FROM public.erasure_roots(:'person'::uuid) r ORDER BY r.org_id::text;
SQL
) || { echo 'erase-account: the lookup failed.' >&2; exit 1; }
# No user row: either no such person or an account already erased and detached; the function says which.

label=dry
(( execute == 1 )) && label=execute

# R6PD-1: a shared account is refused before anything is locked. The set and the test are the ones
# erase_account() uses after its locks (0108; its latest definition is in 0115): the roots and their children, and a user there
# of another person. Locking first would lock the org for every person in it, only to learn that
# refusal. Read only; the function checks again after its own locks, so a person who joins in
# between is still refused (the account then stays locked, as before).
shared=$("${PSQL[@]}" -v "person=$person" <<'SQL'
SELECT EXISTS (
  SELECT 1 FROM public.users u
  WHERE u.person_id IS NOT NULL AND u.person_id <> :'person'::uuid
    AND u.org_id IN (SELECT g.id FROM public.organizations g
                      WHERE g.id IN (SELECT r.org_id FROM public.erasure_roots(:'person'::uuid) r)
                         OR g.parent_org_id IN (SELECT r.org_id FROM public.erasure_roots(:'person'::uuid) r)));
SQL
) || { echo 'erase-account: the lookup failed.' >&2; exit 1; }
audit() { printf 'erase-account: %s by=%s person=%s mode=%s result=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$by" "$person" "$label" "$1"; }

# A refusal is the function's own word (a known code); anything else is a failure whose first line is shown.
known='no_such_person|account_not_locked|refused_shared_account|refused_legal_hold|refused_active_actions'
refuse() {
  local err=$1 code
  code=$(printf '%s' "$err" | grep -Eo "$known" | head -n 1 || true)
  if [[ -n $code ]]; then
    audit "refused:$code" >&2
    echo "erase-account: refused: $code" >&2
    if [[ $code == account_not_locked ]]; then
      echo 'erase-account: lock the account first: infra/ops/account-lock.sh lock ORG_ID LABEL REASON, for each org --find-email prints, the account org included (a dry run never locks).' >&2
    fi
    exit 3
  fi
  audit failed >&2
  echo "erase-account: failed: $(printf '%s' "$err" | head -n 1)" >&2
  exit 1
}

if [[ $shared == t ]]; then
  refuse 'erase_account: refused_shared_account'
fi

if (( execute == 1 )); then
  # Step 1: lock the account, committed on its own. A refusal in step 2 leaves it locked.
  if [[ -n $orgs ]]; then
    lock_sql=''
    while IFS= read -r o; do
      [[ $o =~ $uuid_re ]] || { echo 'erase-account: unexpected org id from the database.' >&2; exit 1; }
      lock_sql+="SELECT count(*) FROM public.lock_account('$o'::uuid, :'by', :'reason');"$'\n'
    done <<<"$orgs"
    "${PSQL[@]}" -v "by=$by" -v "reason=$reason" >/dev/null <<SQL || { echo 'erase-account: could not lock the account; nothing was erased.' >&2; audit failed >&2; exit 1; }
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL lock_timeout = '20s';
$lock_sql
COMMIT;
SQL
  fi
fi

dry=true
(( execute == 1 )) && dry=false
# Step 2: one transaction, READ COMMITTED (the function refuses anything else). Values travel as psql
# variables and are quoted by psql (:'x'), never spliced into the text.
errfile=$(mktemp)
trap 'rm -f "$errfile"' EXIT
if ! counts=$("${PSQL[@]}" -v "person=$person" -v "by=$by" -v "reason=$reason" -v "dry=$dry" 2>"$errfile" <<'SQL'
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL lock_timeout = '20s';
SELECT class || ' ' || rows FROM public.erase_account(:'person'::uuid, :'by', :'reason', :'dry'::boolean) ORDER BY class;
COMMIT;
SQL
); then
  refuse "$(cat "$errfile")"
fi

if [[ -z $counts ]]; then
  echo 'nothing to erase (no rows in any class).'
else
  printf '%s\n' "$counts"
fi
if (( execute == 1 )); then
  req=$("${PSQL[@]}" -v "person=$person" <<'SQL'
SELECT id FROM public.erasure_requests WHERE person_id = :'person'::uuid ORDER BY created_at DESC LIMIT 1;
SQL
  ) || req=
  echo "erased. erasure_requests id: ${req:-unknown}"
  audit ok
else
  echo 'dry run: nothing changed.'
  audit ok
fi
