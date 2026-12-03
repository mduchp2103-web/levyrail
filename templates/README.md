# Templates (LEV-017)

- [`langchain`](langchain): LangChain tools for an agent that asks Levyrail before it acts, the same
  three as the MCP server. Needs the `levyrail` Python SDK ([`sdks/python`](../sdks/python)) and
  `langchain-core`.
- [`make`](make) and [`zapier`](zapier): the calls of the sample workflow, step by step, for an HTTP
  module; no file to import.
- n8n: [`integrations/n8n`](../integrations/n8n).

Every template completes the sample workflow of
[`docs/integrations/quickstart.md`](../docs/integrations/quickstart.md) and says in its first lines
that it is not tested inside its tool. None of them can approve an action: a person does, with
their own key, in the dashboard. What each is, and what we do not claim:
[`docs/integrations/templates.md`](../docs/integrations/templates.md).
