# Verify after every write tool (`levyrail.verify_after`)

The framework-free core of [ADR-033](../../docs/adr/ADR-033-framework-wrappers.md): after an agent's
write tool runs, ask Levyrail whether the object is really at the source (one
`POST /v1/verifications`, [ADR-032](../../docs/adr/ADR-032-verify-only.md)), tell the model the
answer, and refuse a "done" that has no verified write. Standard library only. The framework
packages (OpenAI Agents, LangChain, Claude Agent SDK) wrap this core and add nothing to the logic.

## A run, step by step

```python
import os
from levyrail.verify_after import Refusal, Tool, create_verify_after

verify = create_verify_after(
    api_key=os.environ["LEVYRAIL_API_KEY"],  # an agent key with verifications:write
    tools={
        "create_notion_page": Tool(
            type="notion.create_page",  # an ADR-032 verifiable type
            expected=lambda args: {"parent": args["parent"], "title": args["title"]},
            object_id=lambda args, result: result["id"],  # the provider's id
        ),
    },
)

run = verify.run(run_id="thread-1")  # one run, one ledger: never shared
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
result = run.gate()  # when the agent is about to finish
if result.must_continue:  # required: give the model result.message and run again
    ...
```

- **The map.** Only the tools you map are verified; nothing is guessed from a name. `expected` is
  pure (it calls nothing). `account` (optional) comes from the run's `context`, never from tool
  arguments or model output.
- **The key** comes from your configuration. The tenant comes from the key on the server.
  `verify.run(api_key=...)` gives one run its own key (a host with several orgs); the runs share
  nothing. A sandbox key is refused (`sandbox_not_verifiable`).
- **Async.** `await run.aafter(call, result)` and `await run.agate()` run the sync transport in a
  worker thread, so the event loop never blocks.

## Options

| Option           | Default       | Meaning                                                                                     |
| ---------------- | ------------- | ------------------------------------------------------------------------------------------- |
| `gate`           | `required`    | `required` continues the run until a write is verified; `report` only records; `off` skips  |
| `min_verified`   | `1`           | the `VERIFIED` writes a run needs; `0` lets a run with no mapped write pass                 |
| `on_no_verdict`  | `closed`      | `open` lets a call that Levyrail could not answer (network, spent quota) not fail the gate  |
| `unmapped`       | `allow`       | `block` refuses any unmapped tool except those in `read_only`                               |
| `max_gate_rounds`| `2`           | rounds the gate gives the model; then `LevyrailGateError`                                   |
| `since_margin_ms`| `60000`       | `since` = the time before the tool ran minus this                                           |

## What the gate checks, and what it does not

It checks that each **mapped** write landed at the source, read by Levyrail with a read-only
credential, and was made at or after `since`. A missing verdict is never a pass, except under
`on_no_verdict="open"`, and then the result lists the call as not checked.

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
- Levyrail is not affiliated with the authors of any agent framework.
