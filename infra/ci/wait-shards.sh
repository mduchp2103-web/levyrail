#!/usr/bin/env bash
# The last step of the `check` job of a sharded run: `check` is the required status check, so it
# must not turn green while a test shard is running or has failed. It reads the jobs of this run
# and succeeds only when `plan` and every `tests (...)` job (one per shard, infra/ci/shards.ts)
# finished with success. Needs GH_TOKEN, GITHUB_REPOSITORY, GITHUB_RUN_ID and `actions: read`.
# WAIT_SECONDS (default 2700) and POLL_SECONDS (default 15) are for tests.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
expected=$(node infra/ci/shards.ts names | wc -l)
deadline=$((SECONDS + ${WAIT_SECONDS:-2700}))
idle=0
while :; do
  if ! rows=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/jobs?per_page=100" \
    --jq '.jobs[] | select(.name == "plan" or (.name | startswith("tests ("))) | [.name, .status, (.conclusion // "")] | @tsv'); then
    rows=""
  fi
  bad=$(printf '%s\n' "$rows" | awk -F'\t' '$2 == "completed" && $3 != "success" { print $1 " " $3 }')
  if [ -n "$bad" ]; then
    echo "A job of this run did not succeed:" >&2
    printf '%s\n' "$bad" >&2
    exit 1
  fi
  tests=$(printf '%s\n' "$rows" | awk -F'\t' '$1 ~ /^tests \(/ && $2 == "completed" && $3 == "success"' | wc -l)
  if [ "$tests" -ge "$expected" ]; then
    echo "All $expected test shards succeeded."
    exit 0
  fi
  # `plan` finished well and still no shard exists: `plan` and `check` disagreed about sharding
  # (a failed call to the API on one side). Nothing will ever run them: do not wait for the timeout.
  created=$(printf '%s\n' "$rows" | awk -F'\t' '$1 ~ /^tests \(/' | wc -l)
  planned=$(printf '%s\n' "$rows" | awk -F'\t' '$1 == "plan" && $2 == "completed" && $3 == "success"' | wc -l)
  if [ "$planned" -ge 1 ] && [ "$created" -eq 0 ]; then idle=$((idle + 1)); else idle=0; fi
  if [ "$idle" -ge 4 ]; then
    echo "plan succeeded but created no test shard: plan and check disagreed about sharding. Rerun the run." >&2
    exit 1
  fi
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "Gave up waiting: $tests of $expected test shards succeeded." >&2
    exit 1
  fi
  sleep "${POLL_SECONDS:-15}"
done
