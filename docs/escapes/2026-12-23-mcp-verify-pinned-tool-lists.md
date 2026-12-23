# 2026-12-23: the pinned list of tool inputs in one merged test gains `verify` and `get_verification`

Not an escape (no bug): a record under hard rule 9, because a merged test was edited (kind D of
docs/WORKING_AGREEMENT.md: a registration list gains a name the same PR creates), as for
`undo_action` (2026-12-18-mcp-undo-action-pinned-tool-lists.md).

- **What changed.** `packages/sdk-ts/test/tool-inputs.test.ts` ("names the nine tools"): the ordered
  list of `TOOL_INPUTS` gains `"verify"` and `"get_verification"`. `TOOL_INPUTS` states every input
  the server can take. Nothing was removed and no expectation was loosened: the check that no input
  field names a tenant, a key or a token now also runs on the new fields, and passes.
- **What did not change.** The lists of tools the server _offers_ stay at seven, as on main, in
  `packages/mcp-server/test/{server,http,http-process,stdio,report-result}.test.ts`,
  `tests/adversarial/mcp-http.test.ts`, `sdks/python/tests/test_tools.py` and the landing tests
  that read `tools.json`. The two tools are offered only when `GET /v1/usage` carries
  `verifications` (coordinator decision 8006248922, rule 10), and they are defined in
  `sdks/python/src/levyrail/tools_verify.json`. An earlier commit of this branch had edited those
  lists too; that edit is reverted in full, and each file equals main.
- **Where the new tools are tested.** `packages/mcp-server/test/verify-tool.test.ts` and
  `sdks/python/tests/test_verify_tool.py`, both with the flag on and off.
