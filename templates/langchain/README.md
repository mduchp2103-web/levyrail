# Levyrail in LangChain: three tools that ask before the agent acts

Not tested inside a LangChain agent. The tools are called directly in the tests, against a local
stand-in of the API and against the mock of this repository; check them in your own project. (Tried once
by hand in `create_agent` of `langchain` 1.7.1, with a scripted model and that mock; no automated test
does this.)

This is a template, not an official LangChain integration and not a published package: copy
[`levyrail_tools.py`](levyrail_tools.py) into your project. It gives an agent three tools over the
[Python SDK](../../sdks/python) (`levyrail`), three of the
[MCP server](../../docs/integrations/mcp-server.md)'s tools:

| Tool             | Call                           | What the model gets back                                                     |
| ---------------- | ------------------------------ | ---------------------------------------------------------------------------- |
| `propose_action` | `POST /v1/actions`             | the policy decision (`ALLOW`, `REQUIRE_APPROVAL`, `DENY`) and an `action_id` |
| `check_budget`   | `GET /v1/budget`               | limit, spent, held, available, each a string of micro-units                  |
| `get_receipt`    | `GET /v1/actions/{id}/receipt` | what was decided, approved, run, verified and what it cost                   |

```python
from levyrail_tools import levyrail_tools

tools = levyrail_tools()  # LEVYRAIL_API_KEY, and LEVYRAIL_BASE_URL if you run your own
agent = create_agent(model, tools)  # whichever LangChain agent constructor you use
```

The `payload` of an `http.request` needs `method`, `url` and a `summary` for the person who approves; the
[quickstart](../../docs/integrations/quickstart.md) shows these and the optional `verification`. Say so in your prompt: without the
`summary` the tool answers `invalid_payload`, and the answer does not name the field.

## What the tools do not do

- **They never approve, cancel or execute.** A person approves, with their own key, in the
  dashboard. The agent acts only on `ALLOW`, or after a person approved a `REQUIRE_APPROVAL`.
  The execution token and the result report (steps 3 and 5 of the
  [sample workflow](../../docs/integrations/quickstart.md)) are your own code's, not a tool the
  model can call: give it to a plain function that runs after the approval.
- **They take no tenant.** There is no field for an organisation, a client or an agent; the key
  says who you are. A field the tools do not have is refused in words (`validation_failed` with its
  path) and nothing is sent.
- **Money is a string.** `amount_micros` is a decimal string such as `"250000"` (0.25), never a
  number; a number or a leading zero is refused before any call.

## When a proposal gets no answer

A proposal that times out may exist. The tool then answers `outcome_unknown: true` with the
`idempotency_key` of the call. The model repeats the call with **exactly the same arguments and
that key**, and the API hands back the proposal it already made; it never makes a new key (the
tool says so in its description). The SDK already resends a proposal with its own key after a
network error or a retryable answer (spec §1.6–§1.8); this covers the call that still has no
answer after that.

The key of such a call with **other** content is refused by the tool itself with
`idempotency_key_mismatch`, and nothing is sent: a decision is never shown for content it was not
made for.

## The key

Keep `LEVYRAIL_API_KEY` in your secret store or environment, never in a prompt, a tool input or a
trace. No answer of a tool holds it: an unexpected failure says only `internal_error`.

## Checks

From the repository root, with `langchain-core` and `pytest` installed:

```
PYTHONPATH=sdks/python/src python -m pytest templates/langchain
```

The end-to-end test starts the mock API (`node` and `pnpm` needed) and is skipped without them
The repository's CI does not run this template yet: run the checks yourself.
