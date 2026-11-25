# Codex infrastructure progress — 2026-11-25

## Merged into main

| PR  | Merge SHA                                  | Session result                                                              |
| --- | ------------------------------------------ | --------------------------------------------------------------------------- |
| #63 | `e08f4502ba7db3b308e4f2b786d3cfaa926dde8d` | Observed on main, with green CI and carry-over recorded for head `2f8a9ea`. |
| #62 | `fa071c2744e1addf8b2b8ff815e6d5149a103b80` | Observed on main, with green CI and carry-over recorded for head `bb23bed`. |
| #69 | `745a872fd44c62cb4694b830c6e93169b1de8215` | Retargeted to main and merged on green CI at `352a83f`.                     |
| #70 | `6bec1b3ad20c6775b0531eed53cd26ac7c7a9901` | Updated from main and merged on green CI at `15f34eb`.                      |

GitHub recorded #62 before #63 while this session was checking the repository.
The #63 dependency for B-Adapter is on main.

## Waiting for Claude

- #80 at `e9591b9` is open for exact-head review under ADR-001b.
- The end-to-end worker publish-and-verify smoke depends on the worker and real WordPress adapter.

## Docker verification

Docker Compose started the stack. The seed created three drafts and a separate
technical account and Application Password per site. Both sites passed
`curl --cacert` for the authenticated REST draft read and anonymous public
permalink. Node trusted the same CA and reached both sites on the Compose
network. Only the proxy and PostgreSQL published host ports, all on
`127.0.0.1`. Host Node may need the local DNS mapping documented in the README.

## Founder questions

None.
