# 2026-12-23: the pinned lists of tools in eight merged tests gain `verify` and `get_verification`

Not an escape (no bug): a record under hard rule 9, because merged tests were edited (kind D of
docs/WORKING_AGREEMENT.md: a registration list gains a name the same PR creates), as for
`undo_action` (2026-12-18-mcp-undo-action-pinned-tool-lists.md).

- **What changed.** Only the exact lists of tool names and the word "seven" in four test titles:
  - `packages/mcp-server/test/server.test.ts`, `test/http.test.ts`, `test/http-process.test.ts`,
    `test/stdio.test.ts`, `test/report-result.test.ts` and `tests/adversarial/mcp-http.test.ts`
    (C4's file): each sorted list gains `"get_verification"` and `"verify"`;
  - `packages/sdk-ts/test/tool-inputs.test.ts` ("names the nine tools") and
    `sdks/python/tests/test_tools.py` (renamed
    `test_there_are_nine_tools_and_no_tenant_key_or_token_field`): each ordered list gains
    `"verify"` and `"get_verification"`.

  Nothing was removed and no expectation was loosened. The checks that no input field names a
  tenant, a key or a token now also run on the new tools' fields, and pass. The adversarial test
  still asserts that only agent tools are exported and that there is no approval tool.

- **Why.** agent-discovery §3.1–§3.2 adds two MCP tools on ADR-032's routes. These lists are exact
  on purpose, so adding a tool fails them until it is named.
- **Where the new tools are tested.** `packages/mcp-server/test/verify-tool.test.ts` and
  `sdks/python/tests/test_verify_tool.py`. The drift test `test/tools-json.test.ts` keeps
  `tools.json` equal to the server's tools.
