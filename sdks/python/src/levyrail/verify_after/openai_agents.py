"""The OpenAI Agents SDK adapter of ADR-033 §2.1: each function tool wrapped around a ``Run``.

A function tool's ``on_invoke_tool(ctx, json)`` is wrapped: the guard runs before the tool, the
verification after it, and the model gets the tool's result with the line of §2.5 added. The SDK has
no hook that continues a run from its end, so ``run_with_gate`` is the outer loop of §2.4. Nothing
from the SDK is imported here: a tool is any object with ``name`` and ``on_invoke_tool``.

A tool made with ``@function_tool`` has its errors caught by the SDK before the model reads them,
and turned into a text result. The guard therefore goes *inside* that handler: the error reaches
``tool_failed`` first, and the SDK's own invoker (which its approval check recognises) stays in
place. If a future SDK moves that handler, ``verify_tools`` refuses the tool rather than treat a
failure as a success.
"""

from __future__ import annotations

import copy
import dataclasses
import json
from collections.abc import Awaitable, Callable, Iterable
from typing import Any

from levyrail.verify_after._gate import LevyrailGateError
from levyrail.verify_after._run import Refusal, Run
from levyrail.verify_after._text import clean_name

SOURCE = "openai_agents"  # the ``external.source`` of ADR-033 §2.3
_INVOKER = "_FailureHandlingFunctionToolInvoker"
_TURN_LIMIT = "MaxTurnsExceeded"


def verify_tools(run: Run, tools: Iterable[Any]) -> list[Any]:
    """The tools with every function tool wrapped. A tool with no ``on_invoke_tool`` (a hosted tool
    run by the provider) is returned as it is: Levyrail cannot see it, so it is unmapped. Under
    ``unmapped="block"`` such a tool raises ``ValueError`` unless it is in ``read_only``, because
    the guard cannot refuse a call that the provider makes."""
    run.adopt_source(SOURCE)
    wrapped = []
    for tool in tools:
        if _is_function_tool(tool):
            wrapped.append(_wrap(run, tool))
            continue
        name: Any = getattr(tool, "name", None)
        if run.check_tool(name, {}) is not None:
            raise ValueError(
                f"cannot block the hosted tool `{clean_name(name)}`: the provider runs it, so "
                'Levyrail cannot refuse it. With unmapped="block", list it in read_only or leave '
                "it out."
            )
        wrapped.append(tool)
    return wrapped


def _is_function_tool(tool: Any) -> bool:
    return isinstance(getattr(tool, "name", None), str) and callable(
        getattr(tool, "on_invoke_tool", None)
    )


def _wrap(run: Run, tool: Any) -> Any:
    invoker = tool.on_invoke_tool
    if type(invoker).__name__ != _INVOKER:  # a plain function: its errors reach the wrapper
        return dataclasses.replace(tool, on_invoke_tool=_guarded(run, tool.name, invoker))
    impl = getattr(invoker, "_invoke_tool_impl", None)
    if not callable(impl):
        raise TypeError(
            f"cannot verify the tool `{tool.name}`: this version of openai-agents keeps its "
            "errors where levyrail.verify_after cannot see them (ADR-033 §2.1). Use a version "
            "that the guide names."
        )
    guarded = _guarded(run, tool.name, impl)
    # The SDK's markers and its argument preparation (used by its approval check) live on the
    # function that it built; the copy carries them over.
    guarded.__dict__.update(getattr(impl, "__dict__", {}))
    replaced = copy.copy(invoker)
    replaced._invoke_tool_impl = guarded
    return dataclasses.replace(tool, on_invoke_tool=replaced)


def _guarded(run: Run, name: str, inner: Callable[[Any, str], Awaitable[Any]]) -> Any:
    async def invoke(ctx: Any, input_json: str) -> Any:
        step = run.start(name, _args_of(input_json), call_id=_call_id(ctx))
        if isinstance(step, Refusal):
            return step.message  # the tool does not run; the model reads why
        if step is None:  # unmapped and allowed: it runs, unverified
            return await inner(ctx, input_json)
        try:
            result = await inner(ctx, input_json)
        except BaseException:
            run.tool_failed(step)  # nothing is verified for a tool that failed
            raise
        await run.aafter(step, result)
        return f"{result}\n{run.line(step)}"

    return invoke


def _args_of(input_json: Any) -> Any:
    try:
        return json.loads(input_json)
    except (TypeError, ValueError):
        return {}


def _call_id(ctx: Any) -> Any:
    return getattr(ctx, "tool_call_id", None)


async def run_with_gate(
    run: Run, agent_run: Callable[[Any], Awaitable[Any]], input_data: Any
) -> Any:
    """The outer loop of §2.4: run the agent, check the gate, and while ``required`` has a round
    left, run it again with the history and the gate's message. Ends with ``LevyrailGateError`` if
    the gate never passes. ``agent_run(input)`` is, for example,
    ``lambda i: Runner.run(agent, i)``; its result needs ``to_input_list()``.

    A run that has passed its gate, or ended with ``LevyrailGateError``, has ended: calling this on
    it again raises ``RuntimeError`` (make a new run for each user turn). A result that is paused
    for an approval (``interruptions``) is returned as it is, with no gate, and the run goes on:
    resume it as the SDK describes, then call ``run.finish()``. When the SDK's turn limit ends a
    run first, ``LevyrailGateError`` is raised in its place if the gate has not passed."""
    run._claim()
    ended = False
    try:
        result = await _turn(run, agent_run, input_data)
        while True:
            if getattr(result, "interruptions", None):
                return result
            gate = await run.agate()
            if not gate.must_continue:
                break
            result = await _turn(run, agent_run, [*result.to_input_list(), _user(gate.message)])
        ended = True
        gate.raise_if_exhausted()
        return result
    except LevyrailGateError:
        ended = True  # the gate's error from a turn limit ends the run as well
        raise
    finally:
        run._release(ended=ended)


async def _turn(run: Run, agent_run: Callable[[Any], Awaitable[Any]], items: Any) -> Any:
    try:
        return await agent_run(items)
    except Exception as error:
        if not any(c.__name__ == _TURN_LIMIT for c in type(error).__mro__):
            raise
        (await run.agate(can_continue=False)).raise_if_exhausted()  # the gate's error comes first
        run._end()  # the gate passed on a verified write: the framework's error ends this run
        raise


def _user(message: str) -> dict[str, str]:
    return {"role": "user", "content": message}
