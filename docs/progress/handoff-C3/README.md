# C3 handoff, 7 Dec 2026

Copied from the old session's scratchpad before it was replaced (WIP, not for review).

- `pr-864-report-result.md`, `pr-874-mcp-rate-limit.md`, `pr-875-x402-query-hash.md`: the PR bodies as sent.
- `wait-ci.sh <sha>...`: waits until every check run of each sha has finished and prints one line per sha.
  Run it in the background, never as a foreground sleep.
- `mutation-n8n-example.py`: the pattern used for hand mutation checks (replace one line, run the tests,
  expect red, restore).

The state of every PR and branch is in the handoff comment "[C3] BÀN GIAO 7/12" on #278.
