#!/usr/bin/env bash
# `pnpm lint`, ESLint half: one ESLint process per workspace directory, then one for the rest.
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
ESLINT=./node_modules/.bin/eslint

for dir in apps/* packages/*; do
  [ -d "$dir" ] || continue
  "$ESLINT" --no-error-on-unmatched-pattern "$dir"
done
"$ESLINT" . --ignore-pattern 'apps/**' --ignore-pattern 'packages/**'
