# Templates (LEV-017)

**Start with [`verify-first.md`](verify-first.md):** one HTTP request that checks at the source that a write your
automation made is there. No policy, approval or budget is needed. For n8n it is a workflow to import,
[`n8n/verify-notion-page.json`](n8n/verify-notion-page.json).

The others are for an action that Levyrail allows, or a person approves, before it happens:

- [`langchain`](langchain): LangChain tools for an agent that asks Levyrail before it acts, three of the MCP server's tools (`propose_action`, `check_budget`, `get_receipt`). Needs the `levyrail` Python SDK ([`sdks/python`](../sdks/python)) and
  `langchain-core`.
- [`make`](make) and [`zapier`](zapier): the calls of the sample workflow, step by step, for an HTTP
  module; no file to import.
- n8n: [`integrations/n8n`](../integrations/n8n).

Each of these fits into the sample workflow of
[`docs/integrations/quickstart.md`](../docs/integrations/quickstart.md) and says in its first lines
that it is not tested inside its tool. The LangChain tools cover the proposal and the receipt; the wait, the execution token and the
result are your own code's. None of them can approve an action: a person does, with
their own key, in the dashboard. What each is, and what we do not claim:
[`docs/integrations/templates.md`](../docs/integrations/templates.md).
