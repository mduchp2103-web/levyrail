# 2026-12-10: the pinned lists of tools in seven merged tests gain `get_action` and `list_actions`

Not an escape (no bug): a record under hard rule 9, because merged tests were edited.

- **What changed.** Only the exact lists of tool names and the word "four" in test titles and
  comments: `packages/mcp-server/test/server.test.ts` ("lists exactly the six tools"),
  `test/http.test.ts`, `test/http-process.test.ts`, `test/stdio.test.ts`, `test/report-result.test.ts`
  (each sorted list gains `"get_action"` and `"list_actions"`), `tests/adversarial/mcp-http.test.ts`
  (C4's file; the sorted list gains the two names), and `sdks/python/tests/test_tools.py` (the list
  of names gains them after `"get_receipt"`, the order of `tools.json`; the test is renamed
  `test_there_are_six_tools_and_no_tenant_key_or_token_field`). Allowed by C4 on #278 (comment
  7579816558). Nothing was removed and no expectation was loosened: the guards that no input field names
  a tenant, a key, a token or auth run on the new fields too, and pass. They are why the tool's
  filter is `approval_status`, sent to the API as `authorization_status`.
- **Why.** `get_action` and `list_actions` were proposed spec first on #278 (7579325931) with no
  objection from C2 or C4. These lists are exact on purpose, so adding a tool fails them until it
  is named.
- **Where the new tools are tested.** `packages/mcp-server/test/status-list.test.ts` and
  `sdks/python/tests/test_status_list.py`; the drift tests `test/tools-json.test.ts`,
  `infra/test/landing-content.test.ts` and `infra/test/landing.test.ts` keep `tools.json`, the
  server and the landing pages equal.
- **Why this is the second time (after 2026-12-07).** The pins are deliberate: an added tool is
  always seen, by a red test, before it ships. The repair is not fewer pins but a checklist item, "a
  new MCP tool: the nine pins listed here", which C4 adds to `docs/review-checklist.md` after #1191.
  The nine: the seven lists above, `infra/test/landing-content.test.ts` (the tool names on
  `infra/landing/public/mcp-agent-approval.html`, C6's page) and `infra/test/landing.test.ts` (the
  table rows of `infra/landing/public/docs-mcp.html`, C5's page), both read against `tools.json`;
  plus the drift test `packages/mcp-server/test/tools-json.test.ts`, which needs `tools.json` and
  `tools.py` to change with the server.
- Own commit, named lines only, as the working agreement asks.
