"""ADR-033 §2.1 and §2.4, the OpenAI Agents wrapper, against a stub of its function tool."""

from __future__ import annotations

import asyncio
import dataclasses
import json
from collections.abc import Awaitable, Callable, Mapping
from typing import Any

import pytest

from levyrail.verify_after import LevyrailGateError, Tool, create_verify_after
from levyrail.verify_after.openai_agents import run_with_gate, verify_tools

NOW = 1_766_480_000_123.0
V1 = "00000000-0000-4000-8000-000000000001"
TOOLS = {"create_page": Tool(type="notion.create_page", expected=lambda a: {"title": a["title"]})}


class Port:
    def __init__(self, verdict: str = "VERIFIED") -> None:
        self.verdict = verdict
        self.seen: list[tuple[dict[str, Any], str]] = []

    def create(self, body: Mapping[str, Any], *, idempotency_key: str) -> Mapping[str, Any]:
        self.seen.append((dict(body), idempotency_key))
        return {
            "verification_id": V1,
            "state": "done",
            "verdict": self.verdict,
            "code": None if self.verdict == "VERIFIED" else "page_not_found",
        }

    def get(self, verification_id: str) -> Mapping[str, Any]:
        raise AssertionError(verification_id)


@dataclasses.dataclass
class FnTool:  # the two fields of the SDK's FunctionTool that the wrapper uses
    name: str
    on_invoke_tool: Callable[[Any, str], Awaitable[Any]]


@dataclasses.dataclass
class Ctx:
    tool_call_id: str


def run_of(port: Port, **kw: Any) -> Any:
    return create_verify_after(verifications=port, tools=TOOLS, now=lambda: NOW, **kw).run()


def tool_of(calls: list[str], *, fail: bool = False, name: str = "create_page") -> FnTool:
    async def fn(ctx: Any, input_json: str) -> Any:
        calls.append(input_json)
        if fail:
            raise RuntimeError("tool broke")
        return {"id": "page-1"}

    return FnTool(name, fn)


def invoke(tool: FnTool, args: Any, cid: str = "call_1") -> Any:
    raw = args if isinstance(args, str) else json.dumps(args)

    async def go() -> Any:
        return await tool.on_invoke_tool(Ctx(cid), raw)

    return asyncio.run(go())


def test_a_mapped_tool_runs_once_and_the_model_gets_the_line_with_the_result() -> None:
    port = Port()
    calls: list[str] = []
    run = run_of(port)
    (tool,) = verify_tools(run, [tool_of(calls)])
    out = invoke(tool, {"title": "Launch notes"})
    assert out.startswith("{'id': 'page-1'}\n[levyrail] VERIFIED notion.create_page")
    assert len(calls) == 1 and len(port.seen) == 1
    assert port.seen[0][0]["external"]["action_id"] == "call_1"  # the SDK's tool call id


def test_a_failed_tool_is_raised_again_and_nothing_is_verified() -> None:
    port = Port()
    calls: list[str] = []
    run = run_of(port)
    (tool,) = verify_tools(run, [tool_of(calls, fail=True)])
    with pytest.raises(RuntimeError, match="tool broke"):
        invoke(tool, {"title": "x"})
    assert port.seen == [] and not run.gate(can_continue=False).passed


def test_a_repeat_of_an_unverified_write_is_refused_and_the_tool_does_not_run() -> None:
    calls: list[str] = []
    run = run_of(Port("NOT_FOUND"))
    (tool,) = verify_tools(run, [tool_of(calls)])
    invoke(tool, {"title": "x"})
    refused = invoke(tool, {"title": "x"}, "call_2")
    assert "create_page" in refused and len(calls) == 1


def test_an_unmapped_tool_runs_unverified_or_is_refused_under_block() -> None:
    calls: list[str] = []
    other = tool_of(calls, name="web_search")
    (free,) = verify_tools(run_of(Port()), [other])
    assert invoke(free, {"q": "x"}) == {"id": "page-1"} and len(calls) == 1
    (blocked,) = verify_tools(run_of(Port(), unmapped="block"), [other])
    assert "web_search" in invoke(blocked, {"q": "x"}) and len(calls) == 1


def test_a_hosted_tool_without_a_function_is_returned_as_it_is() -> None:
    hosted = object()
    assert verify_tools(run_of(Port()), [hosted]) == [hosted]


@pytest.mark.parametrize("junk", ["not json", "", "[1, 2]", "null"])
def test_hostile_tool_arguments_never_raise_into_the_tool(junk: str) -> None:
    calls: list[str] = []
    (tool,) = verify_tools(run_of(Port()), [tool_of(calls)])
    invoke(tool, junk)
    assert len(calls) == 1  # the tool ran; a map that cannot read the arguments is NOT_CHECKED


class Result:
    def __init__(self, history: list[Any]) -> None:
        self.history = history

    def to_input_list(self) -> list[Any]:
        return list(self.history)


def test_the_outer_loop_continues_with_the_gates_message_until_the_write_is_verified() -> None:
    port = Port("NOT_FOUND")
    run = run_of(port, max_gate_rounds=2)
    (tool,) = verify_tools(run, [tool_of([])])
    inputs: list[Any] = []

    async def agent_run(inp: Any) -> Result:
        inputs.append(inp)
        if len(inputs) == 1:
            await tool.on_invoke_tool(Ctx("c1"), json.dumps({"title": "x"}))
        elif len(inputs) == 2:
            port.verdict = "VERIFIED"  # the model fixed it and the next attempt passes
        return Result([*(inp if isinstance(inp, list) else [inp]), {"role": "assistant"}])

    result = asyncio.run(run_with_gate(run, agent_run, "write the page"))
    assert len(inputs) == 2 and inputs[1][-1]["role"] == "user"
    assert "create_page" in inputs[1][-1]["content"] and isinstance(result, Result)


def test_the_outer_loop_ends_with_the_error_when_no_round_is_left() -> None:
    run = run_of(Port("NOT_FOUND"), max_gate_rounds=1)
    (tool,) = verify_tools(run, [tool_of([])])
    runs: list[Any] = []

    async def agent_run(inp: Any) -> Result:
        runs.append(inp)
        if len(runs) == 1:
            await tool.on_invoke_tool(Ctx("c1"), json.dumps({"title": "x"}))
        return Result([])

    with pytest.raises(LevyrailGateError, match="create_page: NOT_FOUND"):
        asyncio.run(run_with_gate(run, agent_run, "go"))
    assert len(runs) == 2  # one continuation, then the error


def test_the_wrapper_keeps_a_real_function_tool() -> None:
    agents = pytest.importorskip("agents")
    calls: list[str] = []

    async def fn(ctx: Any, input_json: str) -> Any:
        calls.append(input_json)
        return "ok"

    real = agents.FunctionTool(
        name="create_page",
        description="d",
        params_json_schema={"type": "object"},
        on_invoke_tool=fn,
    )
    (wrapped,) = verify_tools(run_of(Port()), [real])
    assert isinstance(wrapped, agents.FunctionTool) and wrapped.name == "create_page"
    assert wrapped.description == "d" and wrapped is not real


def test_the_example_of_the_guide_runs_with_a_stub_runner() -> None:
    import re
    from pathlib import Path

    guide = (Path(__file__).resolve().parents[1] / "VERIFY_AFTER.md").read_text("utf-8")
    block = next(b for b in re.findall(r"```python\n(.*?)```", guide, re.S) if "openai_agents" in b)
    agents = pytest.importorskip("agents")
    run = run_of(Port())
    calls: list[str] = []

    async def fn(ctx: Any, input_json: str) -> Any:
        calls.append(input_json)
        return "ok"

    create_notion_page = agents.FunctionTool(
        name="create_page",
        description="d",
        params_json_schema={"type": "object"},
        on_invoke_tool=fn,
    )

    class StubRunner:
        @staticmethod
        async def run(agent: Any, items: Any) -> Result:
            (tool,) = agent.tools  # the wrapped tool, as the SDK would call it
            await tool.on_invoke_tool(Ctx("c1"), json.dumps({"title": "x"}))
            return Result([])

    scope: dict[str, Any] = {
        "verify": type("V", (), {"run": lambda self, **kw: run})(),
        "thread_id": "t",
        "create_notion_page": create_notion_page,
        "Runner": StubRunner,
    }
    code = block.replace("from agents import Agent, Runner", "from agents import Agent")
    wrapped = "async def main():\n" + "".join("    " + line + "\n" for line in code.splitlines())
    exec(compile(wrapped + "\n", "VERIFY_AFTER.md", "exec"), scope)  # noqa: S102 (our own guide)
    asyncio.run(scope["main"]())
    assert len(calls) == 1
