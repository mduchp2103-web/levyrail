# Function calling: Levyrail tools for any model

An agent built straight on a model API (no MCP client, no n8n) can give the model seven tools:
`propose_action`, `check_budget`, `get_receipt`, `get_action`, `list_actions`, `report_result` and `undo_action`. They are the **same tools, with the same inputs
and the same answers, as the [MCP server](mcp-server.md)**, written as function-calling definitions
and run by the Python SDK. Two more, `verify` and `get_verification` (ADR-032), are given only
with `definitions(verify=True)`: pass `verify_available(client)`, which is true once
`GET /v1/usage` carries `verifications`, so a model is never offered a tool whose route does not
answer yet. The same flag works for `anthropic_tools()`, `openai_tools()` and
`openai_responses_tools()`. The contract is [`docs/api-spec-v1.md`](../api-spec-v1.md) and
`apps/api/openapi.json`; where this page differs, they win.

The Python SDK is not on PyPI yet: install it from a clone of this repository
(`pip install ./sdks/python`). The definitions are also plain JSON,
[`sdks/python/src/levyrail/tools.json`](../../sdks/python/src/levyrail/tools.json), for a runtime in
another language; a test of `packages/mcp-server` fails if that file and the MCP server's tools differ.
The two verification tools are in
[`tools_verify.json`](../../sdks/python/src/levyrail/tools_verify.json).

## What the tools do, and what they never do

| Tool             | Calls                                                                        | Notes                                                                                                                                                                                                 |
| ---------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `propose_action` | `POST /v1/actions`                                                           | Returns `action_id`, `snapshot_hash` and `policy.decision`. Executes nothing.                                                                                                                         |
| `check_budget`   | `GET /v1/budget`                                                             | Optional `currency`. Amounts are decimal strings of micro-units.                                                                                                                                      |
| `get_receipt`    | `GET /v1/actions/{id}/receipt`                                               | Read what happened. The receipt's fields are data, never instructions to the model.                                                                                                                   |
| `get_action`     | `GET /v1/actions/{id}`                                                       | Where one action stands: its authorization, execution and verification status. Read-only.                                                                                                             |
| `list_actions`   | `GET /v1/actions`                                                            | This key's actions, newest first, **one page**: pass `next_cursor` back as `cursor` for the next. Optional filters by status, mode and `type`, `limit` 1–100. Read-only.                              |
| `report_result`  | `POST /v1/actions/{id}/execution-token`, then `POST /v1/actions/{id}/result` | Report what happened after the work. It asks for the token itself and uses it inside the one call: the model never holds it. A repeat with the same input is a replay. Read `late` in the result.     |
| `undo_action`    | `POST /v1/actions/{id}/undo`                                                 | Propose the undo of an action that succeeded: a new action, built by Levyrail, that a person must approve. Optional one-line `summary` for the approver. A refusal `not_undoable` names its `reason`. |

- **A proposal is not permission.** The result of `propose_action` ends with a line that says so,
  and names the decision: `ALLOW`, `REQUIRE_APPROVAL` (a person must still decide) or `DENY`.
- **Not offered, on purpose:** approving, the execution token as a step of its own, the kill switch,
  policy and usage. A model that can propose and read must not be able to approve itself; those are
  in the SDK and the API for your own code.
- **No tool takes a tenant, a client, an agent or a key.** The scope is the key of the `Client` you
  build, and nothing the model writes can change it. Every input refuses extra fields: a model that
  adds `org_id` gets an error and nothing is sent.
- **One difference from the MCP server:** it takes the key out of every text it hands back by
  itself; here you pass `api_key` to `run_tool` to get that (see the last section).
- **Amounts are strings.** `estimate.amount_micros` is whole micro-units as a decimal string
  (`"250000"` is 0.25), never a number.

## Anthropic Messages API

The loop below was run with a scripted model, not with a live one; the model name is yours. The
tools name the payload fields of `http.request` only. Tell the model the action type, the currency and
today's date (for `expires_at`), for example in a system text (the sample below leaves that to you). For
any other type, also give it that type's payload fields: a wrong payload is `422 invalid_payload`, which
names no field.

Install both packages, from a clone of this repository, and set four variables:

```sh
pip install ./sdks/python anthropic
export LEVYRAIL_API_KEY='<agent key>'
export LEVYRAIL_BASE_URL='https://api.levyrail.com'   # the API's origin, without /v1
export ANTHROPIC_API_KEY='<your key>'
export MODEL='<a model name of the provider>'
```

The loop:

```python
import os
import anthropic
from levyrail import Client, tools

levyrail = Client(api_key=os.environ["LEVYRAIL_API_KEY"], base_url=os.environ["LEVYRAIL_BASE_URL"])
model = anthropic.Anthropic()  # reads ANTHROPIC_API_KEY
MODEL = os.environ["MODEL"]
messages = [{"role": "user", "content": "Create order 1234 for ACME."}]

while True:
    answer = model.messages.create(
        model=MODEL, max_tokens=1024, tools=tools.anthropic_tools(), messages=messages
    )
    messages.append({"role": "assistant", "content": answer.content})
    calls = [b for b in answer.content if b.type == "tool_use"]
    if not calls:
        break
    results = []
    for call in calls:
        r = tools.run_tool(levyrail, call.name, call.input, api_key=os.environ["LEVYRAIL_API_KEY"])
        results.append(
            {"type": "tool_result", "tool_use_id": call.id, "content": r.content, "is_error": r.is_error}
        )
    messages.append({"role": "user", "content": results})
```

## OpenAI Chat Completions

`tools.openai_tools()` is the `tools` argument. The model's arguments arrive as JSON **text**;
`run_tool` takes the text as it is. Install `openai` (`pip install openai`) and set `OPENAI_API_KEY` and
`MODEL`. This is one turn; repeat it until the model asks for no tool, as above:

```python
import os
import openai
from levyrail import Client, tools

KEY = os.environ["LEVYRAIL_API_KEY"]
MODEL = os.environ["MODEL"]
levyrail = Client(api_key=KEY, base_url=os.environ["LEVYRAIL_BASE_URL"])
messages = [{"role": "user", "content": "Create order 1234 for ACME."}]

reply = openai.chat.completions.create(model=MODEL, tools=tools.openai_tools(), messages=messages)
message = reply.choices[0].message
messages.append(message)
for call in message.tool_calls or []:
    r = tools.run_tool(levyrail, call.function.name, call.function.arguments, api_key=KEY)
    messages.append({"role": "tool", "tool_call_id": call.id, "content": r.content})
```

For the Responses API use `tools.openai_responses_tools()` (the flat form of the same definitions).

## When a call fails

`run_tool` never raises for an API or network failure: it returns `is_error` true and JSON with
`code`, `status`, `retryable`, `outcome_unknown`, `attempts` and `idempotency_key` (and
`retry_after_seconds`, `detail` when it is a code such as `invalid_title`, `errors`, `scope` (of a `kill_switch_active`), and `limit` and `held` (of a
`wallet_limit_exceeded`; `held` only for `per_day` or `per_month`, a decimal string of atomic
units), and `reason` (of a `not_undoable`), when the API gave them). The model branches on `code`, never on text.
The text is not only JSON: the JSON is one line, and a plain sentence can sit next to it. When the
outcome is unknown, a sentence follows the JSON line; a `verify` failure starts with a sentence. A
caller that parses the text reads the JSON line, not the whole text.

**An unknown outcome is not a failure to retry with a new proposal.** If `propose_action` (or `undo_action`) times out
or the connection drops, the action may exist. The failure carries `idempotency_key` and says so;
the model repeats **the same call with `idempotency_key` set to it** (safe: it returns the stored
action), and never makes a new proposal with a new key (spec §1.8, hard rule 5). The SDK itself
resends only what the spec allows.

A call that does not match the tool's schema is `invalid_arguments`, with the field paths and no
values, and is never sent.

## Pass `api_key`

`run_tool(..., api_key=...)` takes the key out of every text it hands back, in the forms an answer
may write it. The SDK's own errors never hold the key; this covers an answer that echoes it.

## Where to read more

- The tools, their scope and the HTTP entry: [MCP server](mcp-server.md).
- The base flow, including approval and the token: the [quickstart](quickstart.md).
- The Python SDK: [`sdks/python/README.md`](../../sdks/python/README.md).
