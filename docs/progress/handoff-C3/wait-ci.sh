#!/bin/bash
# wait until all check-runs of the given shas finished; print one line per sha
for sha in "$@"; do
  until s=$(gh api repos/mduchp2103-web/levyrail/commits/$sha/check-runs --jq '[.check_runs[]|"\(.name):\(.status):\(.conclusion)"]|join(" ")' 2>/dev/null) && [ -n "$s" ] && ! echo "$s" | grep -qE "queued|in_progress"; do sleep 40; done
  echo "$sha $s"
done
