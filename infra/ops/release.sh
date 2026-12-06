#!/bin/sh
# The release job (render.yaml `levyrail-migrate`, docs/lev-005/deploy-spec.md §7): migrate as the
# owner, then seed the demo data (only when LEVYRAIL_SEED_DEMO is "true"; the seed decides), then
# list the members of the two group roles and fail on a stranger (roles-report, #286).
# A chain in a script, not in `dockerCommand`: Render keeps the quotes of that field as text, so
# `sh -c "a && b"` reached the shell as one command name (staging, 6 Dec 2026, exit 127).
# Stops at the first failing step; the exit status is that step's.
set -eu
tsx apps/migrate/src/main.ts
tsx infra/seed/seed.ts
tsx infra/checks/roles-report.ts
