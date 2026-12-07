# 2026-12-07: the pinned lists of tools in six merged tests gain `report_result`

Not an escape (no bug): a record under hard rule 9, because merged tests were edited.

- **What changed.** Only the exact lists of tool names and the words "three" in the test titles:
  `packages/mcp-server/test/server.test.ts` ("lists exactly the four tools"),
  `test/http.test.ts`, `test/http-process.test.ts`, `test/stdio.test.ts` (each list gains
  `"report_result"`), and `tests/adversarial/mcp-http.test.ts:36` (C4's file; the sorted list gains `"report_result"`, one
  line; allowed by C4 on #864, comment of 18:33Z; the property it guards stays asserted: only agent
  tools are exported and there is no approval tool), and `sdks/python/tests/test_tools.py` (the list of names gains
  `"report_result"`; the test is renamed `test_there_are_four_tools_and_no_tenant_key_or_token_field`).
  Nothing was removed and no expectation was loosened: the checks that no input field names a tenant,
  a key or a token run on the new tool's fields too, and pass.
- **Why.** The founder decided on 7/12 (#278, 7485140286) that the MCP server gets a fourth tool,
  `report_result`. These lists are exact on purpose, so adding a tool fails them until it is named.
- **Where the new tool is tested.** `packages/mcp-server/test/report-result.test.ts` and
  `sdks/python/tests/test_report_result.py`; the drift test `test/tools-json.test.ts` keeps
  `tools.json` equal to the server's tools.
- Own commit, named lines only, as the working agreement asks.
