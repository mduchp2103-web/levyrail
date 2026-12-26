#!/usr/bin/env bash
set -euo pipefail
umask 077

if (( $# != 2 )); then
  echo 'Usage: restore.sh BACKUP_FILE NEW_DATABASE' >&2
  exit 1
fi
backup=$1
target=$2
if [[ ! $target =~ ^[a-z_][a-z0-9_]{0,62}$ ]]; then
  echo 'Use an unquoted lower-case PostgreSQL database name (up to 63 characters).' >&2
  exit 1
fi

stage=$(mktemp -d)
created=0
cleanup() {
  local status=$?
  if (( status != 0 && created == 1 )); then
    if ! dropdb --no-password --maintenance-db=postgres -- "$target"; then
      printf 'Cleanup failed for newly created database %s\n' "$target" >&2
    fi
  fi
  rm -rf -- "$stage"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' HUP TERM

# Verify a private copy to keep the verified bytes stable through restore.
cp -- "$backup" "$stage/archive"
read -r expected _ < "$backup.sha256"
actual=$(sha256sum -- "$stage/archive")
if [[ $expected != "${actual%% *}" ]]; then
  echo 'Backup SHA-256 mismatch.' >&2
  exit 1
fi

case "$backup" in
  *.dump.gpg)
    gpg --batch --no-tty --decrypt --output "$stage/decrypted" -- "$stage/archive"
    archive="$stage/decrypted"
    ;;
  *.dump)
    if [[ ${BACKUP_ALLOW_PLAINTEXT:-0} != 1 ]]; then
      echo 'Plaintext restore requires BACKUP_ALLOW_PLAINTEXT=1.' >&2
      exit 1
    fi
    archive="$stage/archive"
    ;;
  *) echo 'Expected a .dump.gpg or .dump archive.' >&2; exit 1 ;;
esac

role_ok=$(psql --no-password -X -qAt --set=ON_ERROR_STOP=1 --dbname=postgres <<'SQL'
SELECT count(*) FROM pg_roles
WHERE rolname = 'levyrail_app'
AND NOT (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication);
SQL
)
if [[ $role_ok != 1 ]]; then
  echo 'Provision the restricted levyrail_app role as described in infra/RUNBOOK.md.' >&2
  exit 1
fi

# createdb atomically rejects existing targets, including empty databases.
createdb --no-password --maintenance-db=postgres --template=template0 -- "$target"
created=1
psql --no-password -X -q --set=ON_ERROR_STOP=1 --set=target="$target" --dbname=postgres <<'SQL'
REVOKE ALL ON DATABASE :"target" FROM PUBLIC;
SQL
# Preserve GRANT and REVOKE statements, but assign objects to the restoring role.
restore_err="$stage/restore.err"
if ! pg_restore --no-password --dbname="$target" --no-owner --single-transaction < "$archive" 2> "$restore_err"; then
  cat -- "$restore_err" >&2
  # The dump grants to the four group roles; a fresh cluster has none of them until they are created.
  if missing=$(grep -Eo 'role "levyrail_[a-z_]+" does not exist' -- "$restore_err" | sort -u) && [[ -n $missing ]]; then
    printf 'Missing role: %s\n' "$missing" >&2
    echo 'Create the four group roles first (infra/RUNBOOK.md, "Restore and roles").' >&2
  fi
  exit 1
fi
cat -- "$restore_err" >&2
printf 'Restored into new database %s\n' "$target"
