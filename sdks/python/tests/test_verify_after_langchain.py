"""ADR-033 §2.1 and §2.4, the LangChain wrapper, against a stub tool and (when installed) the real
``StructuredTool``."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

import pytest

from levyrail.verify_after import LevyrailGateError, Tool, create_verify_after
from levyrail.verify_after.langchain import run_with_gate, verify_tools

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


@dataclass
class Msg:  # the two fields of a ToolMessage that the wrapper reads
    content: Any
    tool_call_id: str
    status: str = "success"


class Stub:
    """A tool with LangChain's surface: name, invoke, ainvoke. A sync-only tool, like a plain
    ``@tool``: its ``ainvoke`` calls ``invoke`` again (the trap the wrapper must not fall into)."""

    def __init__(self, name: str = "create_page", fail: str | None = None) -> None:
        self.name = name
        self.fail = fail
        self.ran: list[Any] = []

    def invoke(self, input_: Any, config: Any = None, **kw: Any) -> Any:
        self.ran.append(input_)
        if self.fail == "raise":
            raise RuntimeError("tool broke")
        is_call = isinstance(input_, dict) and input_.get("type") == "tool_call"
        status = "error" if self.fail == "status" else "success"
        return Msg("made page", input_["id"], status) if is_call else "made page"

    async def ainvoke(self, input_: Any, config: Any = None, **kw: Any) -> Any:
        return await asyncio.to_thread(self.invoke, input_, config, **kw)


def run_of(port: Port, **kw: Any) -> Any:
    return create_verify_after(verifications=port, tools=TOOLS, now=lambda: NOW, **kw).run()


def tool_call(title: str = "Launch notes", cid: str = "call_1", name: str = "create_page") -> Any:
    return {"name": name, "args": {"title": title}, "id": cid, "type": "tool_call"}


def test_a_tool_call_runs_the_tool_once_and_the_message_gets_the_line() -> None:
    port, stub = Port(), Stub()
    (tool,) = verify_tools(run_of(port), [stub])
    out = tool.invoke(tool_call())
    assert out.content.startswith("made page\n[levyrail] VERIFIED notion.create_page")
    assert out.tool_call_id == "call_1" and len(stub.ran) == 1 and len(port.seen) == 1
    assert port.seen[0][0]["external"]["action_id"] == "call_1"  # the ToolCall id


def test_async_does_not_guard_twice_for_a_tool_whose_ainvoke_calls_invoke() -> None:
    port, stub = Port(), Stub()
    (tool,) = verify_tools(run_of(port), [stub])
    out = asyncio.run(tool.ainvoke(tool_call()))
    assert "[levyrail] VERIFIED" in out.content
    assert len(stub.ran) == 1 and len(port.seen) == 1  # not two runs of the guard


def test_plain_arguments_work_and_give_text() -> None:
    (tool,) = verify_tools(run_of(Port()), [Stub()])
    out = tool.invoke({"title": "x"})
    assert isinstance(out, str) and out.startswith("made page\n[levyrail] VERIFIED")


def test_a_tool_that_raises_is_raised_again_and_nothing_is_sent() -> None:
    port, run = Port(), run_of(Port())
    (tool,) = verify_tools(run, [Stub(fail="raise")])
    with pytest.raises(RuntimeError, match="tool broke"):
        tool.invoke(tool_call())
    assert port.seen == [] and not run.gate(can_continue=False).passed


def test_a_tool_message_with_status_error_is_not_verified() -> None:
    port = Port()
    (tool,) = verify_tools(run_of(port), [Stub(fail="status")])
    out = tool.invoke(tool_call())
    assert out.status == "error" and out.content == "made page" and port.seen == []


def test_a_repeat_of_an_unverified_write_is_refused_and_the_tool_does_not_run() -> None:
    stub = Stub()
    (tool,) = verify_tools(run_of(Port("NOT_FOUND")), [stub])
    tool.invoke(tool_call())
    refused = tool.invoke(tool_call(cid="call_2"))
    assert "create_page" in str(getattr(refused, "content", refused)) and len(stub.ran) == 1


def test_an_unmapped_tool_runs_or_is_refused_under_block() -> None:
    stub = Stub("web_search")
    (free,) = verify_tools(run_of(Port()), [stub])
    assert free.invoke({"q": "x"}) == "made page" and len(stub.ran) == 1
    (blocked,) = verify_tools(run_of(Port(), unmapped="block"), [stub])
    assert "web_search" in blocked.invoke({"q": "x"}) and len(stub.ran) == 1


def test_an_object_that_is_not_a_tool_is_returned_as_it_is() -> None:
    thing = object()
    assert verify_tools(run_of(Port()), [thing]) == [thing]


@pytest.mark.parametrize(
    "junk", [None, 5, "x", [], {"type": "tool_call", "args": 5, "id": "c1"}, {"title": 1}]
)
def test_hostile_input_never_raises_from_the_wrapper(junk: Any) -> None:
    stub = Stub()
    (tool,) = verify_tools(run_of(Port()), [stub])
    tool.invoke(junk)  # the stub tool accepts anything; the wrapper must add nothing that raises
    assert stub.ran == [junk]


def test_the_outer_loop_continues_with_the_gates_message_then_ends_with_the_error() -> None:
    run = run_of(Port("NOT_FOUND"), max_gate_rounds=1)
    (tool,) = verify_tools(run, [Stub()])
    turns: list[list[Any]] = []

    async def agent_run(messages: list[Any]) -> list[Any]:
        turns.append(messages)
        if len(turns) == 1:
            await tool.ainvoke(tool_call())
        return [*messages, ("assistant", "done")]

    with pytest.raises(LevyrailGateError, match="create_page: NOT_FOUND"):
        asyncio.run(run_with_gate(run, agent_run, [("user", "write it")]))
    assert len(turns) == 2 and turns[1][-1][0] == "user" and "create_page" in turns[1][-1][1]


def test_the_outer_loop_returns_the_history_when_the_write_is_verified() -> None:
    run = run_of(Port())
    (tool,) = verify_tools(run, [Stub()])

    async def agent_run(messages: list[Any]) -> list[Any]:
        await tool.ainvoke(tool_call())
        return [*messages, ("assistant", "done")]

    history = asyncio.run(run_with_gate(run, agent_run, [("user", "write it")]))
    assert history[-1] == ("assistant", "done")


def test_a_real_structured_tool_keeps_its_class_schema_and_gets_the_line() -> None:
    tools = pytest.importorskip("langchain_core.tools")
    messages = pytest.importorskip("langchain_core.messages")

    def create_page(title: str) -> str:
        """Create a page."""
        return f"page for {title}"

    real = tools.StructuredTool.from_function(create_page)
    port = Port()
    (tool,) = verify_tools(run_of(port), [real])
    assert isinstance(tool, tools.StructuredTool) and tool.name == "create_page"
    assert tool.args == real.args and tool is not real
    out = tool.invoke(tool_call())
    assert isinstance(out, messages.ToolMessage) and "[levyrail] VERIFIED" in out.content
    out2 = asyncio.run(tool.ainvoke(tool_call(cid="call_2", title="Two")))
    assert "[levyrail] VERIFIED" in out2.content and len(port.seen) == 2  # sync-only: once each
    refusing = verify_tools(run_of(Port("NOT_FOUND")), [real])[0]
    refusing.invoke(tool_call())
    refused = refusing.invoke(tool_call(cid="call_9"))
    assert isinstance(refused, messages.ToolMessage) and refused.tool_call_id == "call_9"


def test_the_example_of_the_guide_runs(monkeypatch: pytest.MonkeyPatch) -> None:
    import re
    from pathlib import Path

    from levyrail.verify_after import langchain as module

    guide = (Path(__file__).resolve().parents[1] / "VERIFY_AFTER.md").read_text("utf-8")
    block = next(b for b in re.findall(r"```python\n(.*?)```", guide, re.S) if "langchain" in b)
    run = run_of(Port())
    stub = Stub()
    given: list[Any] = []
    real = module.verify_tools

    def spy(r: Any, tools: Any) -> list[Any]:
        given.extend(real(r, tools))  # what the example hands to the agent
        return list(given)

    monkeypatch.setattr(module, "verify_tools", spy)

    async def agent_run(messages: list[Any]) -> list[Any]:
        await given[0].ainvoke(tool_call())
        return [*messages, ("assistant", "done")]

    scope: dict[str, Any] = {
        "verify": type("V", (), {"run": lambda self, **kw: run})(),
        "thread_id": "t",
        "create_notion_page": stub,
        "agent_run": agent_run,
    }
    body = "".join("    " + line + "\n" for line in block.splitlines())
    exec(compile("async def main():\n" + body + "    return history\n", "guide", "exec"), scope)  # noqa: S102
    history = asyncio.run(scope["main"]())
    assert history[-1] == ("assistant", "done") and len(stub.ran) == 1
