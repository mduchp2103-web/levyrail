"""ADR-033 §2.1 and §2.4, the OpenAI Agents wrapper, against a stub of its function tool."""

from __future__ import annotations

import asyncio
import dataclasses
import importlib
import json
import threading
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
    outcome = run.calls[0].outcome
    assert outcome is not None and (outcome.state, outcome.reason) == ("NOT_CHECKED", "tool_failed")


def test_a_cancelled_tool_is_never_verified_and_the_cancellation_goes_on() -> None:
    port = Port()

    async def fn(ctx: Any, input_json: str) -> Any:
        raise asyncio.CancelledError

    run = run_of(port)
    (tool,) = verify_tools(run, [FnTool("create_page", fn)])
    with pytest.raises(asyncio.CancelledError):
        invoke(tool, {"title": "x"})
    outcome = run.calls[0].outcome
    assert port.seen == [] and outcome is not None and outcome.reason == "tool_failed"


def test_the_requests_say_where_they_come_from() -> None:
    port = Port()
    (tool,) = verify_tools(run_of(port), [tool_of([])])
    invoke(tool, {"title": "x"})
    assert port.seen[0][0]["external"]["source"] == "openai_agents"


def test_verifying_does_not_block_the_event_loop() -> None:
    release = threading.Event()
    got: list[bool] = []

    class Slow(Port):
        def create(self, body: Mapping[str, Any], *, idempotency_key: str) -> Mapping[str, Any]:
            got.append(release.wait(2))  # set by a task of the loop, if the loop is not blocked
            return super().create(body, idempotency_key=idempotency_key)

    (tool,) = verify_tools(run_of(Slow()), [tool_of([])])

    async def go() -> None:
        async def ticker() -> None:
            await asyncio.sleep(0.05)
            release.set()

        task = asyncio.create_task(ticker())
        await tool.on_invoke_tool(Ctx("c1"), json.dumps({"title": "x"}))
        await task

    asyncio.run(go())
    assert got == [True]  # the loop ran the ticker while the verification waited


# --- the SDK's own invoker catches a tool's error and returns text (agents/tool.py) ---


class _FailureHandlingFunctionToolInvoker:  # the name is how the adapter recognises the SDK's
    """The shape of the SDK's invoker: it catches the error of the tool and returns text."""

    def __init__(self, impl: Any) -> None:
        self._invoke_tool_impl = impl

    def prepare_arguments(self, input_json: str, name: str) -> Any:
        prepare = getattr(self._invoke_tool_impl, "__agents_prepare_arguments__", None)
        return prepare(input_json, name) if prepare is not None else None

    async def __call__(self, ctx: Any, input_json: str) -> Any:
        try:
            return await self._invoke_tool_impl(ctx, input_json)
        except Exception:
            return "An error occurred while running the tool."


def sdk_tool(*, fail: bool, prepare: Any = None) -> FnTool:
    async def impl(ctx: Any, input_json: str) -> Any:
        if fail:
            raise RuntimeError("502")
        return "made"

    if prepare is not None:
        impl.__agents_prepare_arguments__ = prepare  # type: ignore[attr-defined]
    return FnTool("create_page", _FailureHandlingFunctionToolInvoker(impl))


def test_an_error_that_the_sdk_turns_into_text_is_still_a_failed_call() -> None:
    port = Port()
    run = run_of(port)
    (tool,) = verify_tools(run, [sdk_tool(fail=True)])
    out = invoke(tool, {"title": "x"})
    assert out == "An error occurred while running the tool."  # the model reads the SDK's text
    assert port.seen == [] and "[levyrail]" not in out
    outcome = run.calls[0].outcome
    assert outcome is not None and (outcome.state, outcome.reason) == ("NOT_CHECKED", "tool_failed")


def test_a_tool_of_the_sdk_that_works_gets_the_line_and_keeps_its_invoker() -> None:
    prepared = object()
    run = run_of(Port())
    original = sdk_tool(fail=False, prepare=lambda input_json, name: prepared)
    (tool,) = verify_tools(run, [original])
    assert type(tool.on_invoke_tool) is _FailureHandlingFunctionToolInvoker
    invoker: Any = tool.on_invoke_tool
    assert invoker.prepare_arguments("{}", "create_page") is prepared
    assert invoke(tool, {"title": "x"}).startswith("made\n[levyrail] VERIFIED")
    before: Any = original.on_invoke_tool
    assert before._invoke_tool_impl is not invoker._invoke_tool_impl  # guarded, not the original


def test_an_sdk_that_hides_its_handler_is_refused_not_trusted() -> None:
    class _FailureHandlingFunctionToolInvoker:
        async def __call__(self, ctx: Any, input_json: str) -> Any:
            return "x"

    with pytest.raises(TypeError, match="cannot verify the tool `create_page`"):
        verify_tools(run_of(Port()), [FnTool("create_page", _FailureHandlingFunctionToolInvoker())])


def test_a_repeat_of_an_unverified__write_is_refused_and_the_tool_does_not_run() -> None:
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


class Hosted:
    """A tool the provider runs (web search): it has a name and no function to wrap."""

    def __init__(self, name: Any) -> None:
        self.name = name


def test_a_hosted_tool_is_refused_under_block_unless_it_is_read_only() -> None:
    # S1 of the gate of this PR: `unmapped="block"` must not let a provider-run tool through.
    with pytest.raises(ValueError, match="web_search"):
        verify_tools(run_of(Port(), unmapped="block"), [Hosted("web_search")])
    for nameless in (object(), Hosted(None), Hosted(7)):
        with pytest.raises(ValueError):
            verify_tools(run_of(Port(), unmapped="block"), [nameless])
    ok = Hosted("web_search")
    run = run_of(Port(), unmapped="block", read_only=["web_search"])
    assert verify_tools(run, [ok]) == [ok]  # listed as read-only
    assert verify_tools(run_of(Port(), unmapped="allow"), [ok]) == [ok]  # the default allows it
    assert verify_tools(run_of(Port(), unmapped="block"), []) == []


def test_the_hosted_tool_message_names_it_without_control_characters() -> None:
    with pytest.raises(ValueError) as err:
        verify_tools(run_of(Port(), unmapped="block"), [Hosted("web\nsearch\x1b[31m")])
    assert "\n" not in str(err.value) and "\x1b" not in str(err.value)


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
    assert len(inputs) == 2 and isinstance(result, Result)
    message = inputs[1][-1]["content"]
    assert "create_page" in message
    # the whole history goes on, then the gate's message as a user turn
    assert inputs[1] == [
        "write the page",
        {"role": "assistant"},
        {"role": "user", "content": message},
    ]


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


class MaxTurnsExceeded(Exception):  # the SDK's turn limit, by name
    pass


def test_a_turn_limit_that_ends_the_run_first_ends_with_the_gates_error() -> None:
    run = run_of(Port("NOT_FOUND"))
    (tool,) = verify_tools(run, [tool_of([])])

    async def agent_run(inp: Any) -> Result:
        await tool.on_invoke_tool(Ctx("c1"), json.dumps({"title": "x"}))
        raise MaxTurnsExceeded("max turns")

    with pytest.raises(LevyrailGateError, match="create_page: NOT_FOUND") as info:
        asyncio.run(run_with_gate(run, agent_run, "go"))
    assert isinstance(info.value.__context__, MaxTurnsExceeded)  # the SDK's error is kept


def test_a_turn_limit_after_a_verified_write_is_the_sdks_error_and_other_errors_pass_through() -> (
    None
):
    run = run_of(Port())
    (tool,) = verify_tools(run, [tool_of([])])

    async def limited(inp: Any) -> Result:
        await tool.on_invoke_tool(Ctx("c1"), json.dumps({"title": "x"}))
        raise MaxTurnsExceeded("max turns")

    with pytest.raises(MaxTurnsExceeded):
        asyncio.run(run_with_gate(run, limited, "go"))

    async def broken(inp: Any) -> Result:
        raise KeyError("other")

    with pytest.raises(KeyError):
        asyncio.run(run_with_gate(run_of(Port("NOT_FOUND")), broken, "go"))


def test_a_run_paused_for_an_approval_is_returned_without_the_gate() -> None:
    run = run_of(Port())
    paused = Result([])
    paused.interruptions = ["approve create_page"]  # type: ignore[attr-defined]
    calls: list[Any] = []

    async def agent_run(inp: Any) -> Result:
        calls.append(inp)
        return paused

    assert asyncio.run(run_with_gate(run, agent_run, "go")) is paused
    assert calls == ["go"] and run.calls == []  # no continuation, no gate


def _real_tool(agents: Any, fn: Any, **kw: Any) -> Any:
    return agents.function_tool(fn, name_override="create_page", **kw)


def _context(agents: Any, args: str, cid: str = "call_1") -> Any:
    tool_context = importlib.import_module("agents.tool_context")

    return tool_context.ToolContext(
        context=None, tool_name="create_page", tool_call_id=cid, tool_arguments=args
    )


@pytest.mark.parametrize("custom", [False, True])
def test_a_real_tool_that_raises_is_not_verified(custom: bool) -> None:
    agents = pytest.importorskip("agents")

    def create_page(title: str) -> str:
        raise RuntimeError("502")

    kw = {"failure_error_function": lambda ctx, e: "custom text"} if custom else {}
    port = Port()
    run = run_of(port)
    (tool,) = verify_tools(run, [_real_tool(agents, create_page, **kw)])
    args = json.dumps({"title": "x"})
    out = asyncio.run(tool.on_invoke_tool(_context(agents, args), args))
    assert ("custom text" if custom else "error occurred") in out and "[levyrail]" not in out
    outcome = run.calls[0].outcome
    assert port.seen == [] and outcome is not None and outcome.reason == "tool_failed"


def test_a_real_tool_that_works_gets_the_line_and_its_approval_check_is_unchanged() -> None:
    agents = pytest.importorskip("agents")
    evaluate_function_tool_approval = importlib.import_module(
        "agents.util._approvals"
    ).evaluate_function_tool_approval

    async def never(ctx: Any, params: Any, call_id: Any) -> bool:
        return False  # the policy asks for no approval

    def create_page(title: str, n: int = 5) -> str:
        return f"page {title} {n}"

    real = _real_tool(agents, create_page, needs_approval=never)
    (wrapped,) = verify_tools(run_of(Port()), [real])
    args = json.dumps({"title": "x"})  # the model leaves n out: validation adds the default
    out = asyncio.run(wrapped.on_invoke_tool(_context(agents, args), args))
    assert out.startswith("page x 5\n[levyrail] VERIFIED")

    async def outcome(tool: Any) -> str:
        context = agents.RunContextWrapper(context=None)
        return str((await evaluate_function_tool_approval(tool, context, args, "call_1")).outcome)

    # the SDK asks for approval when validation changed the arguments; wrapping must not hide that
    assert asyncio.run(outcome(wrapped)) == asyncio.run(outcome(real)) == "require_approval"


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
