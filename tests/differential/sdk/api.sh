#!/usr/bin/env bash
# Both SDKs against the real API over HTTP on a real PostgreSQL: packs and confirmation lists.
#   PY=<python with cryptography> OUT=<folder> DATABASE_URL=postgres://… bash tests/differential/sdk/api.sh
# The two test files are copied into apps/ for the run and removed after it.
set -euo pipefail
: "${PY:?}" "${OUT:?}" "${DATABASE_URL:?}"
here=$(cd "$(dirname "$0")" && pwd); root=$(cd "$here/../../.." && pwd)
a="$root/apps/worker/test/zz-sdk-packs.pg.test.ts"; b="$root/apps/api/test/zz-sdk-confirmations.pg.test.ts"
trap 'rm -f "$a" "$b"' EXIT
cp "$here/api/packs.pg.test.ts.txt" "$a"; cp "$here/api/confirmations.pg.test.ts.txt" "$b"
export PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="$root/sdks/python/src" DLPY="$here/api/packs.py" CFPY="$here/api/confirmations.py"
export OUT="$OUT/api.out"; rm -f "$OUT"
(cd "$root" && pnpm --filter @levyrail/sdk build > /dev/null)
(cd "$root/apps/worker" && pnpm exec vitest run test/zz-sdk-packs)
(cd "$root/apps/api" && pnpm exec vitest run test/zz-sdk-confirmations)
cat "$OUT"
