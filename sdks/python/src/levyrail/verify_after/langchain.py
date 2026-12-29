"""The LangChain adapter of ADR-033 §2.1: each tool wrapped around a ``Run``.

``verify_tools(run, tools)`` returns each tool as a copy of a subclass of its own class (so the
class, name and schema stay, and ``bind_tools`` and a tool node see the same tool). LangChain runs
every tool through ``run`` / ``arun``, which ``invoke``, ``ainvoke``, ``batch`` and a tool node all
call, and which parse the input and call ``_run`` / ``_arun``. The copy therefore works at those two
levels (§2.2):

* ``run`` / ``arun`` run the guard (with the tool call id, and without the arguments that a graph
  injects into the call) and, afterwards, the verification and the line of §2.5;
* ``_run`` / ``_arun`` record whether the tool body ran and what it returned (the value the map
  reads), and whether it raised. An error that LangChain then turns into text
  (``handle_tool_error``) is still a failed call, and so is an input that failed validation before
  the body ran.

Nothing from LangChain is imported here (by name only, for the ``ToolMessage`` of a refusal):
a tool is any object with ``name``, ``run``, ``arun``, ``_run`` and ``_arun``. ``run_with_gate`` is
the outer loop of §2.4 for a plain LangChain agent; a LangGraph graph calls ``run.agate()`` in a
node of its own and routes on ``must_continue``.
"""

from __future__ import annotations

import copy
import functools
import importlib
from collections.abc import Awaitable, Callable, Iterable
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any

from levyrail.verify_after._gate import LevyrailGateError
from levyrail.verify_after._run import Call, Refusal, Run
from levyrail.verify_after._text import clean_name

SOURCE = "langchain"  # the ``external.source`` of ADR-033 §2.3
_MARK = "__levyrail_run__"
_TURN_LIMIT = "GraphRecursionError"
_PAUSE = "GraphInterrupt"  # also its ``NodeInterrupt``, by the class list


@dataclass
class _Slot:
    """What one guarded call saw of its own tool body."""

    step: Call
    ran: bool = False
    failed: bool = False
    raw: Any = None


_SLOT: ContextVar[_Slot | None] = ContextVar("levyrail_langchain_slot", default=None)


def verify_tools(run: Run, tools: Iterable[Any]) -> list[Any]:
    """The tools with each wrapped. An object that is not a LangChain tool is returned as it is (a
    provider tool that LangChain does not run is unmapped); under ``unmapped="block"`` it raises
    ``ValueError`` unless it is in ``read_only``, because the guard cannot refuse a call that the
    provider makes. A tool already wrapped for this run is returned as it is; one wrapped for
    another run is an error."""
    run.adopt_source(SOURCE)
    wrapped = []
    for tool in tools:
        if _is_tool(tool):
            wrapped.append(_wrap(run, tool))
            continue
        name = _provider_name(tool)
        if run.check_tool(name, {}) is not None:
            raise ValueError(
                f"cannot block the provider tool `{clean_name(name)}`: the provider runs it, so "
                'Levyrail cannot refuse it. With unmapped="block", list it in read_only or leave '
                "it out."
            )
        wrapped.append(tool)
    return wrapped


def _provider_name(tool: Any) -> Any:
    """A provider tool's name: a dict's ``name`` or else its ``type`` (``{"type": "web_search"}``),
    or an object's ``name``. Anything else has no name, and ``check_tool`` blocks it."""
    if isinstance(tool, dict):
        return tool.get("name") or tool.get("type")
    return getattr(tool, "name", None)


def _is_tool(tool: Any) -> bool:
    return isinstance(getattr(tool, "name", None), str) and all(
        callable(getattr(tool, m, None)) for m in ("run", "arun", "_run", "_arun")
    )


def _wrap(run: Run, inner: Any) -> Any:
    marked = getattr(type(inner), _MARK, None)
    if marked is run:
        return inner
    if marked is not None:
        raise ValueError(f"the tool `{inner.name}` is already wrapped for another run")
    cls = type(inner)
    name: str = inner.name

    def begin(tool_input: Any, tool_call_id: Any) -> Call | Refusal | None:
        return run.start(name, _model_args(inner, tool_input), call_id=tool_call_id)

    def run_(self: Any, tool_input: Any, *args: Any, tool_call_id: Any = None, **kw: Any) -> Any:
        step = begin(tool_input, tool_call_id)
        if isinstance(step, Refusal):
            return _answer(name, tool_call_id, step.message)
        if step is None:
            return cls.run(self, tool_input, *args, tool_call_id=tool_call_id, **kw)
        slot = _Slot(step)
        token = _SLOT.set(slot)
        try:
            result = cls.run(self, tool_input, *args, tool_call_id=tool_call_id, **kw)
        except BaseException as error:
            _failed(run, step, error)
            raise
        finally:
            _SLOT.reset(token)
        if slot.failed or not slot.ran:  # the body raised, or the input never reached it
            run.tool_failed(step)
            return result
        run.after(step, slot.raw)
        return _with_line(result, run.line(step))

    async def arun_(
        self: Any, tool_input: Any, *args: Any, tool_call_id: Any = None, **kw: Any
    ) -> Any:
        step = begin(tool_input, tool_call_id)
        if isinstance(step, Refusal):
            return _answer(name, tool_call_id, step.message)
        if step is None:
            return await cls.arun(self, tool_input, *args, tool_call_id=tool_call_id, **kw)
        slot = _Slot(step)
        token = _SLOT.set(slot)
        try:
            result = await cls.arun(self, tool_input, *args, tool_call_id=tool_call_id, **kw)
        except BaseException as error:
            _failed(run, step, error)
            raise
        finally:
            _SLOT.reset(token)
        if slot.failed or not slot.ran:
            run.tool_failed(step)
            return result
        await run.aafter(step, slot.raw)
        return _with_line(result, run.line(step))

    # ``functools.wraps`` keeps the signature that LangChain reads to decide whether to hand the
    # body its ``run_manager`` and ``config``.
    @functools.wraps(cls._run)
    def body(self: Any, *args: Any, **kw: Any) -> Any:
        slot = _SLOT.get()
        if slot is None:
            return cls._run(self, *args, **kw)
        slot.ran = True
        try:
            slot.raw = cls._run(self, *args, **kw)
        except BaseException:
            slot.failed = True
            raise
        return slot.raw

    @functools.wraps(cls._arun)
    async def abody(self: Any, *args: Any, **kw: Any) -> Any:
        slot = _SLOT.get()
        if slot is None:
            return await cls._arun(self, *args, **kw)
        slot.ran = True
        try:
            slot.raw = await cls._arun(self, *args, **kw)
        except BaseException:
            slot.failed = True
            raise
        return slot.raw

    sub = type(
        f"Verified{cls.__name__}",
        (cls,),
        {"run": run_, "arun": arun_, "_run": body, "_arun": abody, _MARK: run},
    )
    wrapped = copy.copy(inner)
    object.__setattr__(wrapped, "__class__", sub)
    return wrapped


def _failed(run: Run, step: Call, error: BaseException) -> None:
    """The tool raised. LangGraph's pause (``interrupt()``) is an exception that is not a failure:
    the call waits and the graph runs the tool again on resume. Matched by name, as the limit is."""
    if any(c.__name__ == _PAUSE for c in type(error).__mro__):
        run.pause(step)
    else:
        run.tool_failed(step)


def _model_args(inner: Any, tool_input: Any) -> Any:
    """The arguments the model gave: a graph adds its state, the config and so on to the call, and
    those would make every turn a different call to the repeat guard (§2.4)."""
    filter_ = getattr(inner, "_filter_injected_args", None)
    if isinstance(tool_input, dict) and callable(filter_):
        try:
            return filter_(tool_input)
        except Exception:
            return tool_input
    return tool_input


def _is_message(result: Any) -> bool:
    return hasattr(result, "content") and hasattr(result, "tool_call_id")


def _with_line(result: Any, line: str) -> Any:
    """The line goes on a text result or a ``ToolMessage``; any other return value (a dict, a
    LangGraph ``Command``) is passed on unchanged, because turning it into text would lose it."""
    if isinstance(result, str):
        return f"{result}\n{line}"
    if not _is_message(result):
        return result
    message = copy.copy(result)
    content = result.content
    if isinstance(content, str):
        message.content = f"{content}\n{line}"
    elif isinstance(content, list):
        message.content = [*content, {"type": "text", "text": line}]
    return message


def _answer(name: str, tool_call_id: Any, text: str) -> Any:
    """A refusal as the tool's result: a ``ToolMessage`` for a tool call (so the model reads it),
    else the text."""
    if isinstance(tool_call_id, str) and tool_call_id:
        try:  # by name: LangChain is an optional extra, and a type checker need not have it
            message = importlib.import_module("langchain_core.messages").ToolMessage
        except ImportError:
            return text
        return message(content=text, tool_call_id=tool_call_id, name=name, status="error")
    return text


async def run_with_gate(
    run: Run, agent_run: Callable[[list[Any]], Awaitable[list[Any]]], messages: list[Any]
) -> list[Any]:
    """The outer loop of §2.4: run the agent on ``messages`` (it returns the whole history), check
    the gate, and while ``required`` has a round left run it again with the history and the gate's
    message as a user turn. A turn that ends with a call paused by LangGraph's ``interrupt()`` is
    returned as it is, with no gate, and the run stays open: resume it with the same function (a
    call left waiting by an earlier turn does not turn the gate off for a later one). Ends with
    ``LevyrailGateError`` if the gate never passes. A run that has passed its gate or ended with
    that error has ended: calling this on it again raises ``RuntimeError`` (make a new run for each
    user turn). When
    LangGraph's recursion limit ends a run first, ``LevyrailGateError`` is raised in its place if
    the gate has not passed; otherwise the framework's error is raised."""
    run._claim()
    ended = False
    try:
        before = run._pause_count()
        history = await _turn(run, agent_run, messages)
        while True:
            # a graph hands back its state on interrupt(): the run waits. Only a pause of this turn
            # counts: a call left waiting by an earlier turn, and never resumed, meets the gate
            # (which fails closed on it)
            if run._pause_count() > before and run._waiting():
                return history  # not ended: the same run is resumed
            before = run._pause_count()
            gate = await run.agate()
            if not gate.must_continue:
                break
            history = await _turn(run, agent_run, [*history, ("user", gate.message)])
        ended = True
        gate.raise_if_exhausted()
        return history
    except LevyrailGateError:
        ended = True
        raise
    finally:
        run._release(ended=ended)


async def _turn(
    run: Run, agent_run: Callable[[list[Any]], Awaitable[list[Any]]], messages: list[Any]
) -> list[Any]:
    try:
        return await agent_run(messages)
    except Exception as error:
        if not any(c.__name__ == _TURN_LIMIT for c in type(error).__mro__):
            raise
        (await run.agate(can_continue=False)).raise_if_exhausted()  # the gate's error comes first
        run._end()  # the gate passed on a verified write: the framework's error ends this run
        raise
