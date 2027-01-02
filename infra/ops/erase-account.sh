#!/usr/bin/env bash
# Operator command: erase one customer's account on request (LEV-010; docs/lev-010/spec-erasure.md §6,
# ADR-010). A wrapper over the database function erase_account() (migration 0068); the function does
# the work and refuses what must not be erased. The founder (or an operator he names) runs it on his
# own machine. There is no public route and no button.
#
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/erase-account.sh --find-email ADDRESS|-
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/erase-account.sh --person PERSON_ID --by LABEL --reason TEXT
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/erase-account.sh --person PERSON_ID --by LABEL --reason TEXT --execute [--confirm CODE]
#
# * --find-email prints "person=<id> orgs=<ids>" and nothing else; the orgs are the person's own ones
#   (erasure_roots: the account the person holds and its clients, ADR-017a §2.7a), which are the ones
#   to lock. None for a person who is only a member of other accounts. Give "-" instead of the address
#   to read it from standard input, so it stays out of the shell history and the process list.
# * Both modes first list every org of the person: "org <id> own" (its content is erased) or
#   "org <id> joined agent_keys=<n>" (someone else's org: only what is the person's there is changed,
#   and n agent keys the person made are revoked, so agents that use them stop: tell its owner first).
#   When an org is joined, the dry run ends with a code for that list, and --execute needs it
#   (--confirm CODE): the operator confirms the list that was read, and a list that changed is refused.
# * Without --execute it is a dry run: it prints the rows per class the real run would change and
#   "dry run: nothing changed". The account must already be locked (infra/ops/account-lock.sh lock):
#   the function refuses an unlocked account, and a dry run never locks anything.
# * Both modes first refuse, before anything is locked (erasure_refusal; R6PD-1): an own org that
#   another person is a member of (refused_shared_account), a joined org whose last owner the person is
#   (refused_last_owner), and a joined org whose account has no recorded holder (refused_no_holder).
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
       erase-account.sh --person PERSON_ID --by OPERATOR_LABEL --reason TEXT [--execute [--confirm CODE]]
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
confirm=
while (( $# > 0 )); do
  case $1 in
    --find-email) (( $# >= 2 )) || usage; mode=find; find_email=$2; shift 2 ;;
    --person) (( $# >= 2 )) || usage; person=$2; shift 2 ;;
    --by) (( $# >= 2 )) || usage; by=$2; shift 2 ;;
    --reason) (( $# >= 2 )) || usage; reason=$2; shift 2 ;;
    --execute) execute=1; shift ;;
    --confirm) (( $# >= 2 )) || usage; confirm=$2; shift 2 ;;
    *) usage ;;
  esac
done

if [[ $mode == find ]]; then
  [[ -z $person$by$reason$confirm ]] || usage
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

# The person's own orgs (erasure_roots): the account the person holds and its clients, which is exactly
# the set whose content erase_account() erases.
orgs=$("${PSQL[@]}" -v "person=$person" <<'SQL'
SELECT r.org_id FROM public.erasure_roots(:'person'::uuid) r ORDER BY r.org_id::text;
SQL
) || { echo 'erase-account: the lookup failed.' >&2; exit 1; }
# None: no such person, or a person who is only a member of other accounts; the function says which.

label=dry
(( execute == 1 )) && label=execute

# R6PD-1: what would be refused is refused before anything is locked. Locking first would lock the org
# for every person in it, only to learn that refusal. The question is the one erase_account() asks
# before and after its own locks (erasure_refusal), so a person who joins in between is still refused
# (the account then stays locked, as before). Not for a person already erased.
refusal=$("${PSQL[@]}" -v "person=$person" <<'SQL'
SELECT coalesce(public.erasure_refusal(p.id), '') FROM public.people p WHERE p.id = :'person'::uuid AND p.deleted_at IS NULL;
SQL
) || { echo 'erase-account: the lookup failed.' >&2; exit 1; }
audit() { printf 'erase-account: %s by=%s person=%s mode=%s result=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$by" "$person" "$label" "$1"; }

# A refusal is the function's own word (a known code); anything else is a failure whose first line is shown.
known='no_such_person|account_not_locked|refused_no_holder|refused_last_owner|refused_shared_account|refused_legal_hold|refused_active_actions'
refuse() {
  local err=$1 code org
  code=$(printf '%s' "$err" | grep -Eo "$known" | head -n 1 || true)
  if [[ -n $code ]]; then
    audit "refused:$code" >&2
    # The org whose open work holds the erasure back, when the function names one (a joined org).
    org=$(printf '%s' "$err" | grep -Eo "$code org=[0-9a-f-]{36}" | head -n 1 | sed "s/^$code//" || true)
    echo "erase-account: refused: $code$org" >&2
    if [[ $code == account_not_locked ]]; then
      echo 'erase-account: lock the account first: infra/ops/account-lock.sh lock ORG_ID LABEL REASON, for each org --find-email prints, the account org included (a dry run never locks).' >&2
    fi
    exit 3
  fi
  audit failed >&2
  echo "erase-account: failed: $(printf '%s' "$err" | head -n 1)" >&2
  exit 1
}

if [[ -n $refusal ]]; then
  refuse "erase_account: $refusal"
fi

# Every org of the person, once, as own or joined (ADR-017a §2.7a), before anything is changed.
list=$("${PSQL[@]}" -v "person=$person" <<'SQL'
SELECT 'org ' || s.org_id || ' ' || s.scope || CASE WHEN s.scope = 'own' THEN '' ELSE ' agent_keys=' || (
         SELECT count(*) FROM public.api_keys k JOIN public.users u ON u.id = k.created_by_user_id
          WHERE k.org_id = s.org_id AND k.agent_id IS NOT NULL AND k.revoked_at IS NULL
            AND u.person_id = :'person'::uuid) END
  FROM public.erasure_orgs(:'person'::uuid) s ORDER BY s.scope DESC, s.org_id;
SQL
) || { echo 'erase-account: the lookup failed.' >&2; exit 1; }
code=
[[ -z $list ]] || printf '%s\n' "$list"
if [[ $list == *' joined '* ]]; then
  code=$(printf '%s' "$list" | sha256sum | cut -c1-12)
  if (( execute == 1 )) && [[ $confirm != "$code" ]]; then
    echo 'erase-account: the person is a member of an org that belongs to someone else (joined above). Run the dry run, read its list, tell the owner of each joined org about its agent keys, then pass its code: --confirm CODE. Nothing was changed.' >&2
    audit not-confirmed >&2
    exit 2
  fi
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
  [[ -z $code ]] || echo "to confirm this list: --confirm $code"
  echo 'dry run: nothing changed.'
  audit ok
fi
