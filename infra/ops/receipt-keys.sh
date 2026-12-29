#!/usr/bin/env bash
# Operator command: the public side of a receipt signing key (ADR-018a §2.1, §2.6, §2.7; runbook
# docs/runbook/receipt-signing-keys.md). It writes only the public row in `receipt_signing_keys`
# through the three owner functions (migration 0114); the private key never touches this script.
#
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/receipt-keys.sh list
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/receipt-keys.sh add KID PUBLIC_KEY_HEX ISSUER [ACTIVATED_AT]
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/receipt-keys.sh retire KID [--yes]
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/receipt-keys.sh revoke KID compromised|lost|other [UNTRUSTED_FROM] [--yes]
#   MIGRATION_DATABASE_URL=<owner url> infra/ops/receipt-keys.sh resign [BATCH]
#
# retire and revoke cannot be undone: they print the target and the key's current row, then ask for
# the kid to be typed again (from a terminal), or take --yes in a script. Put the owner URL in the
# environment with `read -rs MIGRATION_DATABASE_URL; export MIGRATION_DATABASE_URL`, never inline
# on the command line (shell history).
#
# UNTRUSTED_FROM (ADR-023 §4.3) is the earliest time the private key may have been in other hands, as a UTC
# time like 2026-12-20T10:00:00Z. It is public and set once. Leave it out when nobody can say: it is then the
# time the key was added. A lost key takes none: it is untrusted from its revocation.
#
# resign queues one re-sign job for every action whose latest receipt version is signed only by a
# revoked key (ADR-018a §2.7; the worker then signs it again with an active key). Run it after a
# revoke has committed. It calls queue_receipt_resign(BATCH) in a transaction of its own (READ
# COMMITTED, as the function requires) until a call returns fewer than BATCH (default 500, 1 to
# 10000), then prints the total and lists the actions that need manual review (a re-sign ended without a
# signature). It refuses while an issuer with a revoked key has no active key, and stops after 100000 calls.
# Safe to run again: an action with a queued or claimed re-sign job is
# skipped, and so is one whose re-sign job ended without a signature after the latest revocation.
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
  echo '       receipt-keys.sh retire KID [--yes]' >&2
  echo '       receipt-keys.sh revoke KID compromised|lost|other [UNTRUSTED_FROM] [--yes]' >&2
  echo '       receipt-keys.sh resign [BATCH]' >&2
  echo '  needs MIGRATION_DATABASE_URL (the owner of the database) in the environment' >&2
  exit 2
}
yes=0
if (( $# >= 1 )) && [[ ${!#} == --yes ]]; then
  yes=1
  set -- "${@:1:$#-1}"
fi
(( $# >= 1 )) || usage
action=$1
if (( yes )) && [[ $action != retire && $action != revoke ]]; then usage; fi
batch=500
kid_re='^lr-[0-9]{4}(0[1-9]|1[0-2])-[0-9a-f]{8}$'
issuer_re='^(https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*|http://(localhost|127\.0\.0\.1))(:[0-9]{1,5})?$'
case $action in
  list) (( $# == 1 )) || usage ;;
  add)
    (( $# == 4 || $# == 5 )) || usage
    [[ $2 =~ $kid_re ]] || { echo 'KID must look like lr-202612-5664c620.' >&2; exit 2; }
    [[ $3 =~ ^[0-9a-f]{64}$ ]] || { echo 'PUBLIC_KEY_HEX must be 64 lower-case hex characters (the raw 32-byte public key).' >&2; exit 2; }
    # A private Ed25519 seed is also 64 hex characters. The kid carries the first 8 hex characters of
    # sha256 of the PUBLIC key (ADR-018a §2.1), so a seed (or any other value) is refused here, on this
    # machine, before anything is sent to a server.
    want=$(printf '%s' "$3" | sed 's/../\\x&/g')
    if command -v sha256sum >/dev/null 2>&1; then
      got=$(printf "$want" | sha256sum | cut -c1-8)
    else
      got=$(printf "$want" | shasum -a 256 | cut -c1-8)
    fi
    [[ ${2:10:8} == "$got" ]] || { echo 'KID does not match PUBLIC_KEY_HEX (the kid ends with the first 8 hex characters of sha256 of the public key). Never pass a private key or a seed here.' >&2; exit 2; }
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
    (( $# == 3 || $# == 4 )) || usage
    [[ $2 =~ $kid_re ]] || { echo 'KID must look like lr-202612-5664c620.' >&2; exit 2; }
    [[ $3 == compromised || $3 == lost || $3 == other ]] || { echo 'The reason must be compromised, lost or other.' >&2; exit 2; }
    if (( $# == 4 )); then
      [[ $3 != lost ]] || { echo 'A lost key takes no time: it is untrusted from its revocation.' >&2; exit 2; }
      [[ $4 =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || { echo 'UNTRUSTED_FROM must be a UTC time like 2026-12-20T10:00:00Z.' >&2; exit 2; }
    fi
    ;;
  resign)
    (( $# == 1 || $# == 2 )) || usage
    if (( $# == 2 )); then
      [[ $2 =~ ^[1-9][0-9]{0,4}$ ]] && (( $2 <= 10000 )) || { echo 'BATCH must be a whole number from 1 to 10000.' >&2; exit 2; }
      batch=$2
    fi
    ;;
  *) usage ;;
esac
if [[ $action == retire || $action == revoke ]] && (( ! yes )) && [[ ! -t 0 ]]; then
  echo "$action cannot be undone: run it from a terminal (you will be asked to type the kid again), or pass --yes." >&2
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
# A percent escape must be two hex digits and never %00 (a NUL cuts the value short).
pct_ok() {
  [[ $1 != *%00* ]] || return 1
  local rest
  rest=$(printf '%s' "$1" | sed -E 's/%[0-9a-fA-F]{2}//g')
  [[ $rest != *%* ]]
}
for part in "${BASH_REMATCH[2]}" "${BASH_REMATCH[4]}" "${BASH_REMATCH[8]}"; do
  pct_ok "$part" || { echo 'MIGRATION_DATABASE_URL has a malformed percent escape.' >&2; exit 2; }
done
unpct() { printf '%b' "${1//%/\\x}"; }
host=${BASH_REMATCH[5]}
host=${host#[}
host=${host%]}
# An inherited libpq variable (PGSERVICE, PGHOSTADDR, PGOPTIONS, PGPASSFILE, PGSSLROOTCERT ...) must
# not decide where or how the owner password is sent: drop every PG* variable, then set our own.
for v in $(compgen -e | grep '^PG' || true); do unset "$v"; done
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
  case $PGHOST in
    localhost | 127.0.0.1 | ::1) ;;
    *)
      # Off this machine the owner password must not travel in clear text.
      if [[ $PGSSLMODE != require && $PGSSLMODE != verify-ca && $PGSSLMODE != verify-full ]]; then
        echo 'MIGRATION_DATABASE_URL: for a remote host sslmode must be require, verify-ca or verify-full.' >&2
        exit 2
      fi
      ;;
  esac
else
  case $PGHOST in
    localhost | 127.0.0.1 | ::1) unset PGSSLMODE ;;
    *) PGSSLMODE=require ;;
  esac
fi
unset MIGRATION_DATABASE_URL

# Values travel as psql variables and are quoted by psql (:'x'), never spliced into text. VERBOSITY
# terse: an error never prints the row it refused (DETAIL lines).
cols="kid, CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN retired_at IS NOT NULL THEN 'retired' ELSE 'active' END AS status, issuer,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS created_at,
  to_char(activated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS activated_at,
  coalesce(to_char(retired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), '-') AS retired_at,
  coalesce(to_char(revoked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), '-') AS revoked_at,
  coalesce(to_char(untrusted_from AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), '-') AS untrusted_from"
kid=${2:-}
pub=${3:-}
iss=${4:-}
act=${5:-}
reason=${3:-}
from=
if [[ $action == revoke ]]; then from=${4:-}; fi
sql() {
  psql -X -q -t -A -F ' ' --no-password -v ON_ERROR_STOP=1 \
    -v "kid=$kid" -v "pub=$pub" -v "iss=$iss" -v "act=$act" -v "reason=$reason" -v "batch=$batch" -v "from=$from"
}

if [[ $action == retire || $action == revoke ]]; then
  # Cannot be undone: show where, and what, before anything is written.
  echo "target: $PGHOST:$PGPORT/$PGDATABASE" >&2
  now=$(sql <<SQL
\set VERBOSITY terse
SELECT $cols FROM public.receipt_signing_keys WHERE kid = :'kid';
SQL
)
  if [[ -z $now ]]; then
    echo "$action: unknown kid." >&2
    exit 1
  fi
  echo "now: $now" >&2
  if [[ $action == retire ]]; then
    done_already=$(sql <<SQL
SELECT retired_at IS NOT NULL FROM public.receipt_signing_keys WHERE kid = :'kid';
SQL
)
    if [[ $done_already == t ]]; then
      echo "retire: already retired; nothing changed."
      exit 0
    fi
  else
    state=$(sql <<SQL
SELECT CASE WHEN revoked_at IS NULL THEN 'live' WHEN revoke_reason = :'reason' THEN 'same' ELSE 'other' END
  FROM public.receipt_signing_keys WHERE kid = :'kid';
SQL
)
    if [[ $state == same ]]; then
      echo "revoke: already revoked; nothing changed."
      [[ -z $from ]] || echo "revoke: UNTRUSTED_FROM was not used: the first one stays (see list)." >&2
      exit 0
    elif [[ $state == other ]]; then
      echo "revoke: already revoked with another reason; refusing (the first reason stays)." >&2
      exit 1
    fi
    if [[ $reason == lost ]]; then
      said='the time of this revocation (a lost key)'
    else
      said=${from:-'the time the key was added (none given: nobody can say when it leaked)'}
    fi
    echo "untrusted from: $said" >&2
  fi
  if (( ! yes )); then
    read -r -p "$action cannot be undone. Type the kid again to confirm: " typed
    [[ $typed == "$kid" ]] || { echo "$action: not confirmed; nothing changed." >&2; exit 1; }
  fi
fi

if [[ $action == resign ]]; then
  echo "target: $PGHOST:$PGPORT/$PGDATABASE" >&2
  # ADR-018a §2.7: a re-sign job stores the same bytes, so it needs an active key of the SAME issuer
  # as the stored payload. Refuse while an issuer with a revoked key that has signed receipts has no
  # key that can sign (not revoked, not retired, activated): the jobs would only wait and retry.
  # Add the new key first (`add`; the 24-hour wait is waived when every other key is revoked).
  nokey=$(sql <<'SQL'
\set VERBOSITY terse
SELECT DISTINCT k.issuer FROM public.receipt_signing_keys k
 WHERE k.revoked_at IS NOT NULL
   AND EXISTS (SELECT 1 FROM public.receipt_signatures s WHERE s.kid = k.kid)
   AND NOT EXISTS (SELECT 1 FROM public.receipt_signing_keys a
                    WHERE a.issuer = k.issuer AND a.revoked_at IS NULL AND a.retired_at IS NULL
                      AND a.activated_at <= clock_timestamp())
 ORDER BY 1;
SQL
)
  if [[ -n $nokey ]]; then
    echo "resign: no active key for these issuers, so nothing was queued; add a key first (receipt-keys.sh add ...):" >&2
    printf '  %s\n' $nokey >&2
    exit 1
  fi
  total=0
  calls=0
  while :; do
    # Its own transaction per batch: the function holds its locks for one batch only.
    n=$(sql <<SQL
\set VERBOSITY terse
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL lock_timeout = '20s';
SELECT public.queue_receipt_resign(:'batch'::integer);
COMMIT;
SQL
)
    # psql prints the SELECT's number, then nothing for COMMIT (-q -t -A): one whole number.
    [[ $n =~ ^[0-9]+$ ]] || { echo "resign: unexpected answer from the database; stopping." >&2; exit 1; }
    total=$((total + n))
    calls=$((calls + 1))
    echo "resign: batch $calls queued $n"
    (( n >= batch )) || break
    (( calls < 100000 )) || { echo "resign: stopping after $calls batches; run it again." >&2; exit 1; }
  done
  echo "resign: done. $total job(s) queued in $calls batch(es)."
  # ADR-018a §2.7: actions whose re-sign job ended without a signature (drift, held for review) after
  # the revocation, and whose latest version is still signed only by revoked keys: manual review.
  # An action signed since at a newer version by a key that is not revoked is left out.
  review=$(sql <<'SQL'
\set VERBOSITY terse
SELECT c.action_id::text FROM (SELECT DISTINCT s.action_id, s.org_id FROM public.receipt_signatures s
                                JOIN public.receipt_signing_keys k ON k.kid = s.kid
                               WHERE k.revoked_at IS NOT NULL) c
 WHERE NOT EXISTS (SELECT 1 FROM public.receipt_signatures g
                     JOIN public.receipt_signing_keys gk ON gk.kid = g.kid
                    WHERE g.action_id = c.action_id AND gk.revoked_at IS NULL
                      AND g.receipt_version = (SELECT max(m.receipt_version) FROM public.receipt_signatures m
                                                WHERE m.action_id = c.action_id))
   AND NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = c.org_id)
   AND EXISTS (SELECT 1 FROM public.jobs q
                WHERE q.action_id = c.action_id AND q.kind = 'receipt_resign'
                  AND q.status NOT IN ('queued', 'claimed')
                  AND q.created_at >= (SELECT max(k3.revoked_at) FROM public.receipt_signatures s3
                                         JOIN public.receipt_signing_keys k3 ON k3.kid = s3.kid
                                        WHERE s3.action_id = c.action_id
                                          AND s3.receipt_version = (SELECT max(m3.receipt_version)
                                                                      FROM public.receipt_signatures m3
                                                                     WHERE m3.action_id = c.action_id)))
 ORDER BY 1 LIMIT 101;
SQL
)
  if [[ -n $review ]]; then
    echo "resign: manual review needed (a re-sign job ended without a signature; the receipt is still signed only by revoked keys):"
    # One row more than the cap is read, only to know whether the list was cut.
    mapfile -t ids <<<"$review"
    printf '  %s\n' "${ids[@]:0:100}"
    if (( ${#ids[@]} > 100 )); then
      echo "resign: and more: only the first 100 by action id are shown; more actions need manual review."
    fi
  fi
  exit 0
fi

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
  revoke) call="SELECT $cols FROM public.revoke_receipt_signing_key(:'kid', :'reason', nullif(:'from', '')::timestamptz)" ;;
esac
# One transaction, READ COMMITTED. lock_timeout so a long transaction cannot hold the command.
out=$(sql <<SQL
\set VERBOSITY terse
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL lock_timeout = '20s';
$call;
COMMIT;
SQL
)
printf '%s\n' "$out"
case $action in
  list) ;;
  revoke)
    echo "$action: done."
    echo "next: infra/ops/receipt-keys.sh resign  (queues re-signing of the receipts this key alone signed)"
    ;;
  *) echo "$action: done." ;;
esac
