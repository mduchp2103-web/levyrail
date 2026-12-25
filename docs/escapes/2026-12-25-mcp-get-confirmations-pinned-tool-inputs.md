# 2026-12-25: the pinned list of tool inputs gains `get_confirmations`

Not an escape (no bug): a record under hard rule 9, because a merged test was edited (kind D of
docs/WORKING_AGREEMENT.md: a registration list gains a name the same PR creates), as for `verify`
(2026-12-23-mcp-verify-pinned-tool-lists.md).

- **What changed.** `packages/sdk-ts/test/tool-inputs.test.ts` ("names the nine tools", now "ten"):
  the ordered list of `TOOL_INPUTS` gains `"get_confirmations"`. Nothing was removed and no
  expectation was loosened: the check that no input field names a tenant, a key or a token also runs
  on the new fields, and passes.
- **What did not change.** Every list of the tools a server offers. The tool is offered only when the
  API's public OpenAPI document names both confirmation lists, and the contract mock serves no such
  document.
- **Where the new tool is tested.** `packages/mcp-server/test/confirmations-tool.test.ts`.
