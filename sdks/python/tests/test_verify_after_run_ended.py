"""A run that has passed (or failed) its gate has ended: ``run_with_gate`` on it again would pass
on the old write (found by C14 on the wrappers, as C16 found it in the TypeScript ``ai-sdk``)."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Mapping
from typing import Any

import pytest

from levyrail.verify_after import LevyrailGateError, Tool, create_verify_after
from levyrail.verify_after import langchain as lc
from levyrail.verify_after import openai_agents as oa

NOW = 1_766_480_000_123.0
V1 = "00000000-0000-4000-8000-000000000001"
TOOLS = {"create_page": Tool(type="notion.create_page", expected=lambda a: {"title": a["title"]})}


class Port:
    def __init__(self, verdict: str = "VERIFIED") -> None:
        self.verdict = verdict

    def create(self, body: Mapping[str, Any], *, idempotency_key: str) -> Mapping[str, Any]:
        return {
            "verification_id": V1,
            "state": "done",
            "verdict": self.verdict,
            "code": None if self.verdict == "VERIFIED" else "page_not_found",
        }

    def get(self, verification_id: str) -> Mapping[str, Any]:
        raise AssertionError(verification_id)


class Result:
    def __init__(self, items: list[Any]) -> None:
        self.items = items
        self.interruptions: list[Any] = []

    def to_input_list(self) -> list[Any]:
        return self.items


def run_of(verdict: str = "VERIFIED", **kw: Any) -> Any:
    port = Port(verdict)
    return create_verify_after(verifications=port, tools=TOOLS, now=lambda: NOW, **kw).run()


class Ctx:
    def __init__(self, tool_call_id: str) -> None:
        self.tool_call_id = tool_call_id


def oa_agent(run: Any, writes: list[bool]) -> Any:
    """A stand-in OpenAI agent: it writes a page only when the list says so for this turn."""
    from dataclasses import dataclass

    @dataclass
    class FnTool:
        name: str
        on_invoke_tool: Any

    async def fn(ctx: Any, input_json: str) -> Any:
        return {"id": "p1"}

    (tool,) = oa.verify_tools(run, [FnTool("create_page", fn)])
    turns = iter(writes)

    async def agent_run(inp: Any) -> Result:
        if next(turns):
            await tool.on_invoke_tool(Ctx(f"c{id(inp)}"), json.dumps({"title": "x"}))
        return Result([])

    return agent_run


def lc_agent(run: Any, writes: list[bool]) -> Any:
    from levyrail.verify_after.langchain import verify_tools
    from test_verify_after_langchain import StubTool

    (tool,) = verify_tools(run, [StubTool()])
    turns = iter(writes)
    count = [0]

    async def agent_run(messages: list[Any]) -> list[Any]:
        if next(turns):
            count[0] += 1
            await tool.arun({"title": "x"}, tool_call_id=f"c{count[0]}")
        return [*messages, ("assistant", "done")]

    return agent_run


@pytest.mark.parametrize("kind", ["openai", "langchain"])
def test_a_second_call_on_a_run_that_passed_its_gate_raises_and_runs_nothing(kind: str) -> None:
    run = run_of()
    agent: Any
    call: Any
    first: Any
    if kind == "openai":
        agent, call, first = oa_agent(run, [True, False]), oa.run_with_gate, "go"
    else:
        agent, call, first = lc_agent(run, [True, False]), lc.run_with_gate, [("user", "go")]
    asyncio.run(call(run, agent, first))
    assert run.gate_result is not None and run.gate_result.passed
    ran: list[int] = []

    async def second(inp: Any) -> Any:
        ran.append(1)
        return await agent(inp)

    with pytest.raises(RuntimeError, match="this run has ended"):
        asyncio.run(call(run, second, first))
    assert ran == []  # the agent was not run: its "done" is not checked against an old write


@pytest.mark.parametrize("kind", ["openai", "langchain"])
def test_a_run_that_ended_with_the_gate_error_has_ended_too(kind: str) -> None:
    run = run_of("NOT_FOUND", max_gate_rounds=0)
    agent: Any
    call: Any
    first: Any
    if kind == "openai":
        agent, call, first = oa_agent(run, [True, True]), oa.run_with_gate, "go"
    else:
        agent, call, first = lc_agent(run, [True, True]), lc.run_with_gate, [("user", "go")]
    with pytest.raises(LevyrailGateError):
        asyncio.run(call(run, agent, first))
    with pytest.raises(RuntimeError, match="this run has ended"):
        asyncio.run(call(run, agent, first))


def test_a_run_paused_for_an_approval_has_not_ended() -> None:
    run = run_of()
    agent = oa_agent(run, [False, True])
    paused = Result([])
    paused.interruptions = ["approval"]

    async def first(inp: Any) -> Result:
        return paused

    assert asyncio.run(oa.run_with_gate(run, first, "go")) is paused
    # resumed and gated by the same call that resumes it, as the docstring says
    asyncio.run(oa.run_with_gate(run, agent, "go"))
    assert run.gate_result is not None
    # (the first write was the second turn's)


def test_a_run_stopped_by_the_frameworks_own_error_may_go_on() -> None:
    run = run_of()

    async def broken(inp: Any) -> Any:
        raise ConnectionError("network")

    with pytest.raises(ConnectionError):
        asyncio.run(oa.run_with_gate(run, broken, "go"))
    agent = oa_agent(run, [True])
    asyncio.run(oa.run_with_gate(run, agent, "go"))
    assert run.gate_result is not None and run.gate_result.passed


@pytest.mark.parametrize("gate", ["required", "report", "off"])
def test_finish_ends_the_run_in_every_mode(gate: str) -> None:
    run = run_of(gate=gate)
    run.finish() if gate != "required" else None
    if gate == "required":
        with pytest.raises(LevyrailGateError):
            run.finish()

    async def agent(inp: Any) -> Result:
        return Result([])

    with pytest.raises(RuntimeError, match="this run has ended"):
        asyncio.run(oa.run_with_gate(run, agent, "go"))


def test_two_calls_at_once_on_one_run_are_refused() -> None:
    run = run_of()

    async def scenario() -> None:
        release = asyncio.Event()

        async def slow(inp: Any) -> Result:
            await release.wait()
            return Result([])

        first = asyncio.ensure_future(oa.run_with_gate(run, slow, "go"))
        await asyncio.sleep(0.05)
        with pytest.raises(RuntimeError, match="already running"):
            await oa.run_with_gate(run, slow, "go")
        release.set()
        with pytest.raises(LevyrailGateError):  # nothing was written: the gate does not pass
            await first

    asyncio.run(scenario())


class MaxTurnsExceeded(Exception):  # the OpenAI SDK's turn limit, by name
    pass


class GraphRecursionError(Exception):  # LangGraph's recursion limit, by name
    pass


def test_a_turn_limit_that_ends_with_the_gates_error_has_ended_the_run() -> None:
    run = run_of("NOT_FOUND")
    inner = oa_agent(run, [True])

    async def limited(inp: Any) -> Any:
        await inner(inp)
        raise MaxTurnsExceeded("max turns")

    with pytest.raises(LevyrailGateError):
        asyncio.run(oa.run_with_gate(run, limited, "go"))
    with pytest.raises(RuntimeError, match="this run has ended"):
        asyncio.run(oa.run_with_gate(run, inner, "go"))


def test_a_recursion_limit_that_ends_with_the_gates_error_has_ended_the_run() -> None:
    run = run_of("NOT_FOUND")
    inner = lc_agent(run, [True])

    async def limited(messages: list[Any]) -> Any:
        await inner(messages)
        raise GraphRecursionError("limit")

    with pytest.raises(LevyrailGateError):
        asyncio.run(lc.run_with_gate(run, limited, [("user", "go")]))
    with pytest.raises(RuntimeError, match="this run has ended"):
        asyncio.run(lc.run_with_gate(run, inner, [("user", "go")]))


@pytest.mark.parametrize("kind", ["openai", "langchain"])
def test_a_turn_limit_after_a_verified_write_is_the_frameworks_error_and_ends_the_run(
    kind: str,
) -> None:
    run = run_of()
    agent: Any
    call: Any
    first: Any
    limit: Any
    if kind == "openai":
        agent, call, first, limit = (
            oa_agent(run, [True, True]),
            oa.run_with_gate,
            "go",
            MaxTurnsExceeded,
        )
    else:
        agent = lc_agent(run, [True, True])
        call, first, limit = lc.run_with_gate, [("user", "go")], GraphRecursionError

    async def limited(inp: Any) -> Any:
        await agent(inp)
        raise limit("limit")

    # the gate had passed (a verified write), so the error is the framework's own ...
    with pytest.raises(limit):
        asyncio.run(call(run, limited, first))
    assert run.gate_result is not None and run.gate_result.passed
    # ... and the run has ended: the next turn would pass on that old write
    with pytest.raises(RuntimeError, match="this run has ended"):
        asyncio.run(call(run, agent, first))


def test_finish_inside_the_agent_is_not_undone_by_a_later_framework_error() -> None:
    run = run_of()
    agent = oa_agent(run, [True, False])

    async def finishing(inp: Any) -> Any:
        await agent(inp)
        run.finish()
        raise ConnectionError("network")

    with pytest.raises(ConnectionError):
        asyncio.run(oa.run_with_gate(run, finishing, "go"))
    with pytest.raises(RuntimeError, match="this run has ended"):
        asyncio.run(oa.run_with_gate(run, agent, "go"))


def test_a_framework_error_stops_a_langchain_run_that_may_go_on() -> None:
    run = run_of()

    async def broken(messages: list[Any]) -> list[Any]:
        raise ConnectionError("network")

    with pytest.raises(ConnectionError):
        asyncio.run(lc.run_with_gate(run, broken, [("user", "go")]))
    asyncio.run(lc.run_with_gate(run, lc_agent(run, [True]), [("user", "go")]))
    assert run.gate_result is not None and run.gate_result.passed
