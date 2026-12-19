# 2026-12-18: the pinned lists of tools in eight merged tests gain `undo_action`

Not an escape (no bug): a record under hard rule 9, because merged tests were edited (kind D of
docs/WORKING_AGREEMENT.md: a registration list gains a name the same PR creates).

- **What changed.** Only the exact lists of tool names and the word "six" in four test titles:
  `packages/mcp-server/test/server.test.ts` ("lists exactly the seven tools"), `test/http.test.ts`,
  `test/http-process.test.ts`, `test/stdio.test.ts`, `test/report-result.test.ts` (each sorted list
  gains `"undo_action"`), `packages/sdk-ts/test/tool-inputs.test.ts` ("names the seven tools"),
  `tests/adversarial/mcp-http.test.ts` (C4's file; the sorted list gains `"undo_action"`, one line;
  the property it guards stays asserted: only agent tools are exported and there is no approval
  tool), and `sdks/python/tests/test_tools.py` (the list gains `"undo_action"`; the test is renamed
  `test_there_are_seven_tools_and_no_tenant_key_or_token_field`). Nothing was removed and no
  expectation was loosened: the checks that no input field names a tenant, a key or a token run on
  the new tool's fields too, and pass.
- **Why.** ADR-020 §3.6 adds an MCP tool that proposes an undo. These lists are exact on purpose, so
  adding a tool fails them until it is named.
- **Where the new tool is tested.** `packages/mcp-server/test/undo-action.test.ts` and
  `sdks/python/tests/test_undo_tool.py`; the drift test `test/tools-json.test.ts` keeps `tools.json`
  equal to the server's tools.
- Own commit, named lines only, as the working agreement asks.
