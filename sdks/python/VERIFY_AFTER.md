# Verify after every write tool (`levyrail.verify_after`)

The framework-free core of [ADR-033](../../docs/adr/ADR-033-framework-wrappers.md): after an agent's
write tool runs, ask Levyrail whether the object is really at the source (one
`POST /v1/verifications`, [ADR-032](../../docs/adr/ADR-032-verify-only.md)), tell the model the
answer, and refuse a "done" that has no verified write. Standard library only. The core is below.
The adapters for OpenAI Agents, LangChain and the Claude Agent SDK (ADR-033) are optional extras of
the same package, each with its own section; a section that is not here yet is an adapter that is
not built yet, and you call the core yourself.

## A run, step by step

Install the SDK from a clone of this repository: `pip install ./sdks/python`. Set `LEVYRAIL_API_KEY` to a
real (not sandbox) agent key. To try the flow without an account, start the contract mock
(`pnpm exec tsx tests/contract/mock/cli.ts`, see the [README](README.md)), use the agent key it prints and
set `LEVYRAIL_BASE_URL` to its address, without `/v1`.

> The `api_key` form needs a deployment where the verify route is enabled; elsewhere it answers `503`, and
> the gate does not pass. `verifications=` takes any object with `create` and `get` in place of
> `api_key=`, for example `verifications=Client(api_key=..., base_url=...).verifications`.

```python
import os
from levyrail.verify_after import Refusal, Tool, create_verify_after


def create_notion_page(parent: dict, title: str) -> dict:
    """Your own tool: it writes the page with Notion's API and returns its answer."""
    return {"id": "<the id of the new page>"}


verify = create_verify_after(
    api_key=os.environ["LEVYRAIL_API_KEY"],  # an agent key (it holds actions:write)
    base_url=os.environ.get("LEVYRAIL_BASE_URL"),  # unset: https://api.levyrail.com
    tools={
        "create_notion_page": Tool(
            type="notion.create_page",  # an ADR-032 verifiable type
            expected=lambda args: {"parent": args["parent"], "title": args["title"]},
            object_id=lambda args, result: result["id"],  # the provider's id
        ),
    },
)

args = {
    "parent": {"page_id": "<uuid>"},
    "title": "Launch page",
}  # "<uuid>": a real lowercase page UUID
run = verify.run(run_id="thread-1")  # one run, one ledger: never shared; one per user turn
step = run.start("create_notion_page", args)  # the guard and the record, one step
if isinstance(step, Refusal):
    reply = step.message  # do not run the tool; give the model this line
else:
    try:
        result = create_notion_page(**args)  # the tool runs once
    except Exception:
        run.tool_failed(step)
        raise
    run.after(step, result)  # never raises; one POST
    reply = f"{result}\n{run.line(step)}"  # the model sees the verdict
while True:  # when the agent is about to finish
    result = run.gate()
    if not result.must_continue:
        break
    # required: give the model result.message and let it run again (two rounds by default)
    print(result.message)
result.raise_if_exhausted()  # no round left: LevyrailGateError, never the model's "done"
```

- **`create_notion_page` is your own tool.** Here it only stands in for one: it returns a dict with the
  page's `id`, which `object_id` reads.
- **The map.** Only the tools you map are verified; nothing is guessed from a name. `expected` is
  pure (it calls nothing). `account` (optional) comes from the run's `context`
  (`verify.run(context={...})`), never from tool arguments or model output. `run.start` returns
  `None` for a tool that is not mapped (and allowed): run it, and do not call `after`. Pass
  `call_id=` to `start` when the framework has its own tool-call id.
- **The end of a run is yours to check.** `run.gate()` never raises: it returns a result. Under
  `required`, loop while `result.must_continue`, then call `result.raise_if_exhausted()` (or use
  `run.finish()`, which does both for streamed output), or the run ends with the model's "done".
- **Make a new run for each user turn.** A run that has passed its gate would pass again on the same
  write. `run_with_gate` of `openai_agents` and `langchain` raises `RuntimeError` on a run that has
  passed its gate, ended with `LevyrailGateError` (a turn limit that ends a run after a verified
  write included) or had `finish()` called. That is the only place the rule is enforced: calling
  `run.gate()` or `run.finish()` again yourself, a reused `ClaudeAgentHooks` and your own graph or
  loop are not stopped. A run paused for an approval, or stopped by the framework's own error
  before its gate was evaluated, may go on, and the writes it already made still count: end it with
  `finish()` when you are done with it.
- **The key** comes from your configuration. The tenant comes from the key on the server.
  `verify.run(api_key=...)` gives one run its own key (a host with several orgs); the runs share
  nothing. A missing per-run key (`None`) is an error, never the configured key: a host with
  several orgs should configure no default key. A sandbox key is refused (`sandbox_not_verifiable`).
- **Every option is checked** when `create_verify_after` is called: a typo in an option name or a
  value raises, and nothing falls back to a weaker setting.
- **Async.** `await run.aafter(call, result)` and `await run.agate()` run the sync transport in a
  worker thread, so the event loop never blocks.

## Claude Agent SDK

Install the extra from this repository (`pip install "./sdks/python[claude-agent-sdk]"`; from PyPI as
`levyrail[claude-agent-sdk]` once the package is published). It is tested with claude-agent-sdk
0.2.204 and needs that or a later version. The SDK's hooks wrap the run: `PreToolUse` refuses an
unmapped tool (`unmapped="block"`) or a repeat of an unverified write, `PostToolUse` verifies the
write and adds the line for the model as `additionalContext`, `PostToolUseFailure` marks the call
as failed (it is never verified), and `Stop` blocks a stop while the gate has a round left.
Requests carry `external.source` `claude_agent_sdk`.

```python
from claude_agent_sdk import ClaudeAgentOptions
from levyrail.verify_after.claude_agent_sdk import claude_agent_hooks

guard = claude_agent_hooks(verify.run(run_id=session_id))
options = ClaudeAgentOptions(hooks=guard.hooks())
```

Run the query and call `finish()` after it. When the SDK ends a run with an error (the turn limit,
say), it raises after the stream, so call `finish()` there too: the gate's error comes first.

```python
from claude_agent_sdk import ResultError, query

try:
    async for message in query(prompt="Write the launch page", options=options):
        ...  # read every message
except ResultError:
    guard.finish()  # LevyrailGateError if no write was verified; then the SDK's error follows
    raise
guard.finish()  # LevyrailGateError if the run ended without a verified write
```

- **Map the tool by the name the hook sees**: `Write` for a built-in tool, `mcp__<server>__<tool>`
  for an MCP tool. The map's `result` is the hook's `tool_response`, unchanged: a dict for a
  built-in tool, and for an MCP tool whatever the SDK passes (often a list of content blocks).
  Write `object_id` for the shape you get.
- **The arguments are those the tool was called with.** If another hook or `can_use_tool` rewrites
  them, `expected` still sees the originals and a changed value shows as `MISMATCH`.
- **A hook cannot raise into the run.** After the last `Stop` the run ends as the model wrote it;
  `finish()` is what raises, so call it after the stream (see Streaming below).
- **`PreToolUse` fails closed.** The SDK counts a hook that raises as "no decision", which would run
  the tool unguarded, so this hook turns its own failure into a deny and its matcher is set to
  `on_failure="block"`. `PostToolUse` and `Stop` have no such setting: a hook that times out
  (120 s and 300 s here; the SDK's default is 60 s) gives the model no line, or lets a stop through,
  and `finish()` still raises if the gate did not pass.
- **Needs a `tool_use_id`**: a call without one cannot be paired with its result, so it is never
  confirmed and the gate does not pass.
- **A call that something else denies after the guard allowed it** (a permission rule, `can_use_tool`
  or another hook) fires no post hook. It stays unconfirmed, a later identical call is refused as
  already called, and `finish()` raises. The run fails closed; start a new run to try again.
- **Subagents.** Hooks also fire inside a subagent. Its tool calls are guarded (a refused tool is
  refused there too) but not recorded or verified, so they never count towards this run's gate.
- The hooks run in your process; a tool that the SDK runs for the provider itself (a hosted tool) has
  no hook and is unmapped.

## OpenAI Agents SDK

Install the extra from this repository (`pip install "./sdks/python[openai-agents]"`; from PyPI as
`levyrail[openai-agents]` once the package is published). It is tested with openai-agents 0.29.0.
Each function tool is wrapped: the guard runs before it, the verification after it, and the model
gets the tool's result with the line added. For a tool made with `@function_tool` the guard sits
inside the SDK's own error handling, so a tool that raises is never verified, whatever the SDK then
tells the model; and the SDK's approval check (`needs_approval`) works as it does without the
wrapper. If a later SDK keeps its errors somewhere the wrapper cannot see, `verify_tools` raises
`TypeError` for that tool instead of trusting it. Requests carry `external.source` `openai_agents`.

This SDK has no hook that continues a run from its end, so `run_with_gate` is the outer loop: it runs
the agent, checks the gate, and while a round is left runs it again with the history and the gate's
message, then raises `LevyrailGateError`.

```python
from agents import Agent, Runner
from levyrail.verify_after.openai_agents import run_with_gate, verify_tools

run = verify.run(run_id=thread_id)
agent = Agent(name="writer", tools=verify_tools(run, [create_notion_page]))
result = await run_with_gate(run, lambda items: Runner.run(agent, items), "Write the launch page")
```

- **Map the tool by its function-tool name** (`create_notion_page` above). The map's `result` is what
  the tool returned, before the line is added.
- **The result reaches the model as text.** The wrapper adds the line with `str()`, so a structured
  output (an image, a file, `ToolOutputText`) becomes its text form with the line. Do not map a tool
  that returns one.
- **Only tools you pass through `verify_tools` are guarded.** Tools of `Agent(mcp_servers=...)`, and
  tools of an agent that you hand off to and did not wrap, run unguarded even under
  `unmapped="block"`. Hosted tools (web search, code interpreter) have no function to wrap: they are
  unmapped and stay unverified. Under `unmapped="block"`, `verify_tools` raises `ValueError` for a
  hosted tool that is not in `read_only`: list it there or leave it out, because the guard cannot
  refuse a call that the provider makes.
- **A run paused for an approval** (`result.interruptions`) is returned by `run_with_gate` as it is,
  with no gate. Resume it as the SDK describes, then call `run.finish()`.
- **The turn limit.** If the SDK's `max_turns` ends a run first, `LevyrailGateError` is raised in its
  place when no write is verified; otherwise the SDK's error is raised.
- **`Runner.run_streamed`** does not work with `run_with_gate` (its result is not awaitable). Stream
  the run yourself and call `run.finish()` after it.
- **A tool's `timeout_seconds` includes the verification**, which can take the server's sync wait
  (up to 10 seconds). Set it above the tool's own time plus that. A tool that times out is not
  verified, and the same call is refused if the model repeats it.

## LangChain and LangGraph

Install the extra from this repository (`pip install "./sdks/python[langchain]"`; from PyPI as
`levyrail[langchain]` once the package is published). It is tested with langchain-core 1.9.6.
`verify_tools` returns each tool as a copy that keeps its class, name and schema. LangChain runs
every tool through `run` / `arun` (`invoke`, `ainvoke`, `batch` and a tool node all end there), and
the copy guards and verifies at that level, so a tool node and an agent that calls `tool.run(...)`
directly are covered alike. Requests carry `external.source` `langchain`.

```python
from levyrail.verify_after.langchain import run_with_gate, verify_tools

run = verify.run(run_id=thread_id)
tools = verify_tools(run, [create_notion_page])  # give the agent these, not the originals
history = await run_with_gate(run, agent_run, [("user", "Write the launch page")])
```

`agent_run(messages)` is your function: it runs the agent with `tools` on the messages and returns
the whole history. `run_with_gate` runs it, checks the gate, and while a round is left runs it again
with the history and the gate's message as a user turn, then raises `LevyrailGateError`.

- **The map reads what the tool body returned**, not the text of the message: a dict stays a dict.
  For a tool with `response_format="content_and_artifact"` it is the `(content, artifact)` pair.
- **The line** is added to a text result and to the content of a `ToolMessage`. Any other return
  value (a dict returned without a tool call, a LangGraph `Command`) is passed on unchanged, so the
  model does not see the line; the call is still verified and counted by the gate.
- **What is not verified:** a tool body that raises, a `ToolException` that `handle_tool_error` turns
  into text, and an input that fails validation before the body runs. Nothing is sent for them.
- **A graph's injected arguments** (`InjectedToolArg`, state, the call's own id) are left out of the
  arguments that the guard and `expected` see, so a growing state does not make a repeat look new.
- **LangGraph:** build the gate into your graph: a node that awaits `run.agate()`, and a conditional
  edge that returns to the agent while the result's `must_continue` is true and goes to the end
  otherwise; call `run.finish()` after the graph ends to raise the error. When the recursion limit
  ends a run first, `run_with_gate` raises `LevyrailGateError` in its place if no write is verified
  (otherwise `GraphRecursionError`); in your own graph catch it and call `run.finish()` yourself.
- **`interrupt()` inside a mapped tool** (an approval before the write) is a pause, not a failed
  tool: nothing is sent, the call stays unresolved (the gate does not pass while it waits), and when
  the graph resumes and runs the tool again with the same call id and arguments, that call replaces
  it. The repeat guard still refuses the same arguments under another call id. **Put the
  `interrupt()` before anything the tool writes:** on resume the whole tool runs again, and nothing
  can tell that it had already written. `graph.invoke` does not raise on an interrupt; it returns
  the state with `__interrupt__`. `run_with_gate` returns a turn that ends with a call waiting as it
  is, with no gate, so resume with the same function; with your own graph, call `run.finish()` only
  after the resumed graph ends. It is checked with langgraph 1.3.6 (`GraphInterrupt`, matched by
  class name).
- **A tool you keep using unwrapped is not guarded.** Give the agent only the copies. A tool is
  wrapped once per run; wrapping it again for the same run returns it, and for another run is an
  error. The copy cannot be pickled, so it does not cross a process pool.
- **Provider tools** that LangChain does not run (a hosted search, say; a dict such as
  `{"type": "web_search_preview"}` for `bind_tools`) have no `run` and stay unmapped. Under
  `unmapped="block"`, `verify_tools` raises `ValueError` for one that is not in `read_only` (a dict
  is named by its `name`, else its `type`): list it there or leave it out, because the guard cannot
  refuse a call that the provider makes.

## Options

| Option            | Default      | Meaning                                                                                                                                                                                                        |
| ----------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools`           | required     | the write tools you map: name to `Tool(type, expected, object_id, account, allow_repeat)`                                                                                                                      |
| `api_key`         | none         | your key from configuration (needs a deployment where the verify route is enabled); or give `verifications` (a client port, or a function of the key)                                                          |
| `base_url`        | the SDK's    | an `https` address, or `http` to localhost; no user name, query or fragment                                                                                                                                    |
| `source`          | `sdk_python` | the ADR-032 `external.source` value                                                                                                                                                                            |
| `gate`            | `required`   | `required` continues the run until a write is verified; `report` only records; `off` skips the gate                                                                                                            |
| `min_verified`    | `1`          | the `VERIFIED` writes a run needs (0 to 1000); two writes on one object count as two; `0` lets a run with no mapped write pass                                                                                 |
| `on_no_verdict`   | `closed`     | `open` lets a call through when Levyrail could not be reached or gave no answer after the retries; a `429` (a spent quota, too many requests) fails the gate in both modes; the run still needs `min_verified` |
| `max_gate_rounds` | `2`          | times the gate continues the run (0 to 10); then `result.exhausted` and `raise_if_exhausted()`                                                                                                                 |
| `unmapped`        | `allow`      | `block` refuses any unmapped tool except those in `read_only`                                                                                                                                                  |
| `read_only`       | none         | tool names that are never verified and never blocked                                                                                                                                                           |
| `since_margin_ms` | `60000`      | `since` is the time before the tool ran minus this (0 to one day)                                                                                                                                              |
| `wait_ms`         | `10000`      | `0` asks for an async verification, anything else a sync one (0 to 10000); see the limits                                                                                                                      |
| `now`             | the clock    | a function returning milliseconds, for tests                                                                                                                                                                   |

## What the gate checks, and what it does not

The gate trusts the verdict it is given and reads nothing itself. With the Levyrail API the
independent read happens on the server; a `verifications=` port of your own is only as good as the
read behind it. The contract mock (`tests/contract/mock`) answers by
the prefix of the object id and reads nothing, so a `VERIFIED` from the mock is not evidence, and a
port of your own that returns `VERIFIED` passes the gate. Use the mock to try the flow, not to
believe a result.

It checks that each **mapped** write landed at the source, read by Levyrail with a read-only
credential, and was made at or after `since`. A missing verdict is never a pass, except when
Levyrail could not be reached or gave no answer after the retries under
`on_no_verdict="open"`, and then the result lists the call as not checked. `open` only stops that
one call from failing the gate: the run still needs `min_verified` writes with a `VERIFIED` verdict
(the default is 1), so with the network down the gate goes on asking until a retry is verified or
its rounds are spent (then `LevyrailGateError`). Only a configuration with `min_verified=0` passes
without one.

It does **not** check that the agent's whole task was right, that an unmapped tool did what the
model says, or that a write is the one the user wanted. Hosted or provider-executed tools, and tools
with no function of their own, cannot be wrapped: they are unmapped.

## Limits

- **The repeat guard compares exact arguments.** A model that changes one character gets past it.
  `1` and `1.0` are one key, `True` and `1` are not; arguments that cannot be keyed share one key, so
  a repeat of such a call is refused. A guarded repeat is never sent: the outcome of the first call
  is unknown (hard rule 5), and the core never runs a tool again.
- **Streaming.** With streamed output the model's last text may reach the user before the gate runs.
  `run.finish()` then raises `LevyrailGateError` after the text. Where "never shown as done" matters,
  buffer the output.
- **`wait_ms`** only chooses `sync` or `async` for the call (0 is async). The server's sync wait is
  10 seconds and the client's own timeout bounds the call (issue #1869).
- **Each verification counts on the org's quota**, the gate's extra attempts included.
  **A call refused with a `429` fails the gate, with `open` too:** an agent can use the quota up, or
  send too many requests, itself. A spent quota stays so until it resets; after too many requests the
  gate's next round checks the call again.
- Levyrail is not affiliated with the authors of any agent framework.
