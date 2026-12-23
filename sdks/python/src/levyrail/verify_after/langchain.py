"""The LangChain adapter of ADR-033 §2.1: each tool wrapped around a ``Run``.

``verify_tools(run, tools)`` returns each tool as a copy whose ``invoke`` and ``ainvoke`` run the
guard, then the original tool, then the verification, and add the line of §2.5 to the result. The
copy keeps the tool's name, schema and class, so ``bind_tools`` and a tool node see the same tool.
Nothing from LangChain is imported here: a tool is any object with ``name``, ``invoke`` and
``ainvoke``. ``run_with_gate`` is the outer loop of §2.4 for a plain LangChain agent; a LangGraph
graph calls ``run.agate()`` in a node of its own and routes on ``must_continue``.
"""

from __future__ import annotations

import copy
import importlib
from collections.abc import Awaitable, Callable, Iterable
from typing import Any

from levyrail.verify_after._run import Refusal, Run


def verify_tools(run: Run, tools: Iterable[Any]) -> list[Any]:
    """The tools with each wrapped. An object without ``name``, ``invoke`` and ``ainvoke`` is
    returned as it is (a provider tool that LangChain does not run is unmapped)."""
    return [_wrap(run, t) if _is_tool(t) else t for t in tools]


def _is_tool(tool: Any) -> bool:
    return (
        isinstance(getattr(tool, "name", None), str)
        and callable(getattr(tool, "invoke", None))
        and callable(getattr(tool, "ainvoke", None))
    )


def _wrap(run: Run, inner: Any) -> Any:
    name: str = inner.name

    def begin(input_: Any) -> Any:
        args, call_id = _split(input_)
        return run.start(name, args, call_id=call_id)

    def refuse(step: Refusal, input_: Any) -> Any:
        return _answer(input_, step.message, inner)

    def invoke(self: Any, input_: Any, config: Any = None, **kwargs: Any) -> Any:
        step = begin(input_)
        if isinstance(step, Refusal):
            return refuse(step, input_)
        if step is None:
            return inner.invoke(input_, config, **kwargs)
        try:
            result = inner.invoke(input_, config, **kwargs)
        except BaseException:
            run.tool_failed(step)
            raise
        if _failed(result):
            run.tool_failed(step)
            return result
        run.after(step, _content(result))
        return _with_line(result, run.line(step))

    async def ainvoke(self: Any, input_: Any, config: Any = None, **kwargs: Any) -> Any:
        step = begin(input_)
        if isinstance(step, Refusal):
            return refuse(step, input_)
        if step is None:
            return await inner.ainvoke(input_, config, **kwargs)
        try:
            result = await inner.ainvoke(input_, config, **kwargs)
        except BaseException:
            run.tool_failed(step)
            raise
        if _failed(result):
            run.tool_failed(step)
            return result
        await run.aafter(step, _content(result))
        return _with_line(result, run.line(step))

    # A subclass of the tool's own class, so isinstance, the schema and the config all stay. The
    # wrappers call ``inner`` (the original), never themselves: a sync-only tool's ``ainvoke``
    # calls ``invoke`` again and would otherwise be guarded twice.
    sub = type(
        f"Verified{type(inner).__name__}", (type(inner),), {"invoke": invoke, "ainvoke": ainvoke}
    )
    wrapped = copy.copy(inner)
    object.__setattr__(wrapped, "__class__", sub)
    return wrapped


def _split(input_: Any) -> tuple[Any, Any]:
    """``(arguments, tool call id)``: a tool node passes the whole ToolCall, a direct call the
    arguments."""
    if isinstance(input_, dict) and input_.get("type") == "tool_call":
        return input_.get("args", {}), input_.get("id")
    return input_, None


def _is_message(result: Any) -> bool:
    return hasattr(result, "content") and hasattr(result, "tool_call_id")


def _content(result: Any) -> Any:
    return result.content if _is_message(result) else result


def _failed(result: Any) -> bool:
    return _is_message(result) and getattr(result, "status", None) == "error"


def _with_line(result: Any, line: str) -> Any:
    if not _is_message(result):
        return f"{result}\n{line}"
    message = copy.copy(result)
    content = result.content
    message.content = (
        f"{content}\n{line}"
        if isinstance(content, str)
        else [*content, {"type": "text", "text": line}]
    )
    return message


def _answer(input_: Any, text: str, inner: Any) -> Any:
    """A refusal as the tool's result: a ToolMessage when called with a ToolCall (so the model
    reads it), else the text."""
    if isinstance(input_, dict) and input_.get("type") == "tool_call":
        message_class = _message_class(inner)
        if message_class is not None:
            return message_class(content=text, tool_call_id=input_.get("id") or "", name=inner.name)
    return text


def _message_class(inner: Any) -> Any:
    try:  # by name: LangChain is an optional extra, and a type checker need not have it
        return importlib.import_module("langchain_core.messages").ToolMessage
    except ImportError:
        return None


async def run_with_gate(
    run: Run, agent_run: Callable[[list[Any]], Awaitable[list[Any]]], messages: list[Any]
) -> list[Any]:
    """The outer loop of §2.4: run the agent on ``messages`` (it returns the whole history), check
    the gate, and while ``required`` has a round left run it again with the history and the gate's
    message as a user turn. Ends with ``LevyrailGateError`` if the gate never passes."""
    history = await agent_run(messages)
    while True:
        gate = await run.agate()
        if not gate.must_continue:
            break
        history = await agent_run([*history, ("user", gate.message)])
    gate.raise_if_exhausted()
    return history
