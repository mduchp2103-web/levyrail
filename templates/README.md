# Templates (LEV-017)

- [`langchain`](langchain): LangChain tools for an agent that asks Levyrail before it acts, the same
  three as the MCP server. Needs the `levyrail` Python SDK ([`sdks/python`](../sdks/python)) and
  `langchain-core`. Tests: `pytest templates/langchain` from the repository root.
- Make, Zapier and any HTTP tool: no file to import; the five steps and what each sends are in
  [`docs/integrations/make-zapier.md`](../docs/integrations/make-zapier.md).
- n8n: [`integrations/n8n`](../integrations/n8n) and [`docs/integrations/n8n.md`](../docs/integrations/n8n.md).

Every template completes the sample workflow of
[`docs/integrations/quickstart.md`](../docs/integrations/quickstart.md). None of them can approve an
action: a person does, with their own key, in the dashboard.
