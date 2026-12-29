#!/usr/bin/env bash
# Does this CI run use the test shards (infra/ci/shards.ts)? Prints `sharded=true|false`.
# Yes for a push to main and for a PR labelled `core`, unless the change is docs only
# (mode=skip of infra/ci/scope.ts). Any failure (file list, scope) answers `false`: the `check`
# job then runs the serial full suite itself, so a failure here never skips tests.
# Environment: EVENT, PR, BEFORE, AFTER, CORE (`true` when the PR has the label), GITHUB_REPOSITORY.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
no() { echo "sharded=false"; echo "No shards: $1." >&2; exit 0; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
list="$tmp/changed.txt"
if [ "${EVENT:-}" = "push" ]; then
  case "${BEFORE:-}" in 0000000000000000000000000000000000000000|"") no "no previous head to compare with" ;; esac
  gh api --paginate "repos/$GITHUB_REPOSITORY/compare/$BEFORE...$AFTER" --jq '.files[]? | .filename, (.previous_filename // empty)' > "$list" \
    || no "the push's file list could not be read"
  [ -s "$list" ] || no "the push's file list is empty"
  if [ "$(wc -l < "$list")" -ge 300 ]; then no "300 files or more in one push"; fi
elif [ "${CORE:-}" = "true" ]; then
  gh api --paginate "repos/$GITHUB_REPOSITORY/pulls/$PR/files" --jq '.[] | .filename, (.previous_filename // empty)' > "$list" \
    || no "the PR's file list could not be read"
else
  no "a PR without the core label"
fi
node infra/ci/scope.ts "$list" > "$tmp/scope.txt" || no "the scope could not be computed"
mode=$(sed -n 's/^mode=//p' "$tmp/scope.txt")
case "$mode" in
  skip) no "docs only" ;;
  full|filtered) echo "sharded=true" ;;
  *) no "the scope gave no usable answer" ;;
esac
