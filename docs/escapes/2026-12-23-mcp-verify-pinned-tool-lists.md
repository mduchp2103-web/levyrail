# 2026-12-23: the pinned lists of tool inputs, and of the tools served against the mock, gain `verify` and `get_verification`

Not an escape (no bug): a record under hard rule 9, because a merged test was edited (kind D of
docs/WORKING_AGREEMENT.md: a registration list gains a name the same PR creates), as for
`undo_action` (2026-12-18-mcp-undo-action-pinned-tool-lists.md).

- **What changed.** `packages/sdk-ts/test/tool-inputs.test.ts` ("names the nine tools"): the ordered
  list of `TOOL_INPUTS` gains `"verify"` and `"get_verification"`. `TOOL_INPUTS` states every input
  the server can take. Nothing was removed and no expectation was loosened: the check that no input
  field names a tenant, a key or a token now also runs on the new fields, and passes.
- **Four tests that run against the contract mock.** `packages/mcp-server/test/stdio.test.ts`,
  `test/http.test.ts`, `test/http-process.test.ts` and `tests/adversarial/mcp-http.test.ts` (C4's
  file) start the real server against
  `tests/contract/mock`. The mock serves `POST` and `GET /v1/verifications`, and its `GET /v1/usage`
  carries `verifications` (ADR-032 §3.8). So the server rightly offers the two tools there. Each
  sorted list gains `"get_verification"` and `"verify"`, and two titles say "nine". This is the
  same edit as the branch's first kind D commit, for these four files only.
- **One more list, found after merge review.** `examples/examples.test.js` ("Claude MCP: walks
  the HTTP contract with a scripted agent", merged by #1980) runs the HTTP handler against the same
  mock, so it too sees nine tools. No CI job runs `examples/*.test.js`, which is why this PR's CI
  did not show it. Its owner fixes the list in a one-file PR after this one merges, under its own
  rule 9 OK.
- **What did not change.** The lists of tools offered where the API does not serve verifications
  stay at seven, as on main: `packages/mcp-server/test/server.test.ts` and
  `test/report-result.test.ts` (an SDK client that answers no usage),
  `sdks/python/tests/test_tools.py`, and the landing tests
  that read `tools.json`. The two tools are offered only when `GET /v1/usage` carries
  `verifications` (coordinator decision 8006248922, rule 10). They are defined in
  `sdks/python/src/levyrail/tools_verify.json`.
- **Where the new tools are tested.** `packages/mcp-server/test/verify-tool.test.ts` and
  `sdks/python/tests/test_verify_tool.py`, both with the flag on and off.
