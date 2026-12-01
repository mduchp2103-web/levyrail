#!/usr/bin/env bash
set -euo pipefail
umask 077

if (( $# != 1 )); then
  echo 'Usage: verify-restore.sh BACKUP_FILE' >&2
  exit 1
fi
: "${PGDATABASE:?Set PGDATABASE to the quiesced Levyrail source database}"
scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
stage=$(mktemp -d)
scratch="levyrail_verify_${stage##*.}"
scratch=${scratch,,}
restored=0
cleanup() {
  local status=$?
  if (( restored == 1 )); then
    dropdb --no-password --maintenance-db=postgres -- "$scratch" || status=1
  fi
  rm -rf -- "$stage"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' HUP TERM

"$scripts/restore.sh" "$1" "$scratch"
restored=1

node - "${scripts}/../../packages/db/drizzle" > "$stage/expected" <<'JS'
const { createHash } = require("node:crypto")
const { readFileSync, readdirSync } = require("node:fs")
const { join } = require("node:path")
const directory = process.argv[2]
const { entries } = JSON.parse(readFileSync(join(directory, "meta", "_journal.json"), "utf8"))
const expectedFiles = entries.map(({ tag }) => tag + ".sql").sort()
const actualFiles = readdirSync(directory).filter((file) => file.endsWith(".sql")).sort()
if (!expectedFiles.length || JSON.stringify(expectedFiles) !== JSON.stringify(actualFiles)) {
  throw new Error("Migration journal does not match the SQL files")
}
for (const { tag, when } of entries) {
  const hash = createHash("sha256").update(readFileSync(join(directory, tag + ".sql"))).digest("hex")
  console.log(when + "|" + hash)
}
JS

psql_check() {
  PGDATABASE="$1" psql --no-password -X -qAt --set=ON_ERROR_STOP=1
}

# Drizzle applies migrations in journal order and numbers them as it goes (id); a journal entry may
# carry an earlier timestamp than the one before it (the journal of this repository does), so the
# history is compared in id order, not by timestamp.
for database in "$PGDATABASE" "$scratch"; do
  psql_check "$database" <<'SQL' > "$stage/applied"
SELECT created_at, hash FROM drizzle.__drizzle_migrations ORDER BY id;
SQL
  diff -u "$stage/expected" "$stage/applied"
done
printf 'Applied migration timestamps and hashes match the repository journal\n'

inventory() {
  psql_check "$1" <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
-- Fail rather than compare counts that a row security policy has filtered.
SET LOCAL row_security = off;

SELECT json_build_array('rls', n.nspname, c.relname, c.relrowsecurity, c.relforcerowsecurity)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p')
AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C";

SELECT json_build_array('append_only', n.nspname, c.relname, t.tgname, t.tgenabled,
                        pg_get_triggerdef(t.oid))
FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_proc p ON p.oid = t.tgfoid
WHERE NOT t.tgisinternal AND p.proname = 'reject_append_only_change'
ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C", t.tgname COLLATE "C";

SELECT format('SELECT json_build_array(''count'', %L, %L, count(*)) FROM %I.%I;',
              n.nspname, c.relname, n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p')
AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"
\gexec
COMMIT;
SQL
}

inventory "$PGDATABASE" > "$stage/source"
inventory "$scratch" > "$stage/restored"
if ! grep -q '^\["append_only"' "$stage/source" ||
   ! grep -q '^\["rls".*, true, ' "$stage/source"; then
  echo 'Source is missing expected append-only triggers or RLS-enabled tables.' >&2
  exit 1
fi
diff -u "$stage/source" "$stage/restored"
printf 'RLS flags, append-only triggers and per-table row counts match the source\n'
