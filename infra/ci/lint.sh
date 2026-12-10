#!/usr/bin/env bash
# `pnpm lint`, ESLint half: one ESLint process per workspace directory, then one for the rest.
# With arguments (`lint.sh apps/api packages/db`): only those directories, one process each.
#
# Why: the config is type-aware (`projectService`), so one `eslint .` keeps the TypeScript program of
# the whole repository in a single heap. That needed more than 8 GB and ran out of memory on CI as
# the repository grew (C1 on #821). A process per directory needs about 1.5 GB at most, and the
# same 889 files are linted with the same config (checked 6/12: the union of the per-directory file
# lists equals the file list of `eslint .`).
#
# Coverage by construction: every directory under apps/ and packages/ is linted by its own process,
# and everything else (infra, tests, scripts, sdks, root files) by the last one, so a new directory
# is never skipped.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

# The heap of each process; `pnpm lint` passes it on the command line (infra/test/ci-workflow.test.ts
# reads it from the `lint` script of package.json), a direct call falls back to the same value.
: "${NODE_OPTIONS:=--max-old-space-size=4096}"
export NODE_OPTIONS
: "${LINT_ESLINT_BIN:=./node_modules/.bin/eslint}"
ESLINT=$LINT_ESLINT_BIN

if [ "$#" -gt 0 ]; then
  # Filtered mode of CI (`check_dirs` of infra/ci/scope.ts): only the given directories, still one
  # process each. One `eslint dir1 dir2 ...` keeps the TypeScript program of all of them in one heap
  # and ran out of memory at 8 GB when a change in packages/contracts reached 23 directories
  # (C3 on #1178, #278 7575574912).
  for dir in "$@"; do
    "$ESLINT" --no-error-on-unmatched-pattern "$dir"
  done
  exit 0
fi

for dir in apps/* packages/*; do
  [ -d "$dir" ] || continue
  "$ESLINT" --no-error-on-unmatched-pattern "$dir"
done
"$ESLINT" . --ignore-pattern 'apps/**' --ignore-pattern 'packages/**'
