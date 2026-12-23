"""ADR-033 §2.1, §2.2 and §2.4, the LangChain wrapper: against a stub that follows LangChain's
``run`` -> ``_run`` protocol (CI installs no framework) and, when installed, the real tools."""

from __future__ import annotations

import asyncio
import inspect
import re
import sys
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Any

import pytest

from levyrail.verify_after import LevyrailGateError, Tool, create_verify_after
from levyrail.verify_after.langchain import run_with_gate, verify_tools

NOW = 1_766_480_000_123.0
V1 = "00000000-0000-4000-8000-000000000001"
TOOLS = {
    "create_page": Tool(type="notion.create_page", expected=lambda a: {"title": a["title"]}),
    "make_item": Tool(
        type="notion.create_page",
        expected=lambda a: {"title": a["title"]},
        object_id=lambda a, result: result["id"],
    ),
}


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
class Msg:  # the fields of a ToolMessage that the wrapper reads
    content: Any
    tool_call_id: str
    status: str = "success"


class ToolFailure(Exception):  # LangChain's ToolException
    pass


class StubTool:
    """LangChain's BaseTool protocol, as far as the wrapper depends on it: ``run`` parses the input,
    calls ``_run`` (with ``run_manager`` only if ``_run`` declares it) and formats the output;
    ``arun`` does the same through ``_arun``, which by default runs the sync ``_run``."""

    def __init__(self, name: str = "create_page", *, returns: Any = "made page") -> None:
        self.name = name
        self.returns = returns
        self.handle_tool_error = False
        self.body_ran: list[dict[str, Any]] = []
        self.got_run_manager: list[Any] = []
        self.raises: BaseException | None = None

    def _filter_injected_args(self, tool_input: dict[str, Any]) -> dict[str, Any]:
        return {k: v for k, v in tool_input.items() if k != "state"}

    def _format(self, content: Any, tool_call_id: Any, status: str) -> Any:
        return Msg(str(content), tool_call_id, status) if tool_call_id else content

    def _parsed(self, tool_input: Any) -> dict[str, Any] | str:
        if not isinstance(tool_input, dict) or not isinstance(tool_input.get("title"), str):
            return "invalid input"  # the validation failed before the body
        return tool_input

    def _kwargs(self, parsed: dict[str, Any]) -> dict[str, Any]:
        kwargs = {k: v for k, v in parsed.items() if k != "state"}
        if "run_manager" in inspect.signature(self._run).parameters:
            kwargs["run_manager"] = "run-manager"
        return kwargs

    def run(self, tool_input: Any, *args: Any, tool_call_id: Any = None, **kw: Any) -> Any:
        parsed = self._parsed(tool_input)
        if isinstance(parsed, str):
            return self._format(parsed, tool_call_id, "error")
        try:
            out = self._run(**self._kwargs(parsed))
        except ToolFailure as error:
            if not self.handle_tool_error:
                raise
            return self._format(str(error), tool_call_id, "error")
        return self._format(out, tool_call_id, "success")

    async def arun(self, tool_input: Any, *args: Any, tool_call_id: Any = None, **kw: Any) -> Any:
        parsed = self._parsed(tool_input)
        if isinstance(parsed, str):
            return self._format(parsed, tool_call_id, "error")
        try:
            out = await self._arun(**self._kwargs(parsed))
        except ToolFailure as error:
            if not self.handle_tool_error:
                raise
            return self._format(str(error), tool_call_id, "error")
        return self._format(out, tool_call_id, "success")

    def _run(self, title: str, run_manager: Any = None) -> Any:
        self.body_ran.append({"title": title})
        self.got_run_manager.append(run_manager)
        if self.raises is not None:
            raise self.raises
        return self.returns

    async def _arun(self, **kw: Any) -> Any:  # the default of BaseTool: the sync body in a thread
        return await asyncio.to_thread(self._run, **kw)


def run_of(port: Port, **kw: Any) -> Any:
    return create_verify_after(verifications=port, tools=TOOLS, now=lambda: NOW, **kw).run()


def reason(run: Any) -> tuple[str, str | None]:
    outcome = run.calls[0].outcome
    assert outcome is not None
    return outcome.state, outcome.reason


def test_a_tool_call_runs_the_body_once_and_the_message_gets_the_line() -> None:
    port, stub = Port(), StubTool()
    (tool,) = verify_tools(run_of(port), [stub])
    out = tool.run({"title": "Launch notes"}, tool_call_id="call_1")
    assert out.content.startswith("made page\n[levyrail] VERIFIED notion.create_page")
    assert out.tool_call_id == "call_1" and len(stub.body_ran) == 1 and len(port.seen) == 1
    body = port.seen[0][0]
    assert body["external"] == {"source": "langchain", "action_id": "call_1"}


def test_plain_arguments_give_text_and_async_runs_the_body_once() -> None:
    port, stub = Port(), StubTool()
    (tool,) = verify_tools(run_of(port), [stub])
    text = tool.run({"title": "x"})
    assert text.startswith("made page\n[levyrail] VERIFIED")
    out = asyncio.run(tool.arun({"title": "y"}, tool_call_id="c2"))
    assert "[levyrail] VERIFIED" in out.content
    assert len(stub.body_ran) == 2 and len(port.seen) == 2  # the sync-only body: once per call


def test_the_body_still_gets_what_langchain_hands_it() -> None:
    stub = StubTool()
    (tool,) = verify_tools(run_of(Port()), [stub])
    assert "run_manager" in inspect.signature(tool._run).parameters
    tool.run({"title": "x"})
    assert stub.got_run_manager == ["run-manager"]


def test_a_body_that_raises_is_raised_again_and_nothing_is_sent() -> None:
    port, run, stub = Port(), run_of(Port()), StubTool()
    stub.raises = RuntimeError("tool broke")
    (tool,) = verify_tools(run, [stub])
    with pytest.raises(RuntimeError, match="tool broke"):
        tool.run({"title": "x"}, tool_call_id="c1")
    assert port.seen == [] and run.calls[0].outcome.reason == "tool_failed"


@pytest.mark.parametrize("call_id", [None, "c1"])
def test_an_error_that_langchain_turns_into_text_is_still_a_failed_call(call_id: Any) -> None:
    port = Port()
    run, stub = run_of(port), StubTool()
    stub.raises, stub.handle_tool_error = ToolFailure("page service said no"), True
    (tool,) = verify_tools(run, [stub])
    out = tool.run({"title": "x"}, tool_call_id=call_id)
    assert "page service said no" in str(getattr(out, "content", out))
    assert "[levyrail]" not in str(getattr(out, "content", out))
    assert port.seen == [] and reason(run) == ("NOT_CHECKED", "tool_failed")


def test_an_input_that_never_reached_the_body_is_a_failed_call() -> None:
    port, run, stub = Port(), run_of(Port()), StubTool()
    (tool,) = verify_tools(run, [stub])
    out = tool.run({"title": 5}, tool_call_id="c1")  # fails validation: the body is not called
    assert out.status == "error" and stub.body_ran == [] and port.seen == []
    assert reason(run) == ("NOT_CHECKED", "tool_failed")


def test_the_async_path_does_not_verify_a_handled_error_or_a_bad_input_either() -> None:
    port = Port()
    run, stub = run_of(port), StubTool()
    stub.raises, stub.handle_tool_error = ToolFailure("page service said no"), True
    (tool,) = verify_tools(run, [stub])
    handled = asyncio.run(tool.arun({"title": "x"}, tool_call_id="c1"))
    assert "[levyrail]" not in handled.content
    bad = asyncio.run(tool.arun({"title": 5}, tool_call_id="c2"))  # the body is never called
    assert bad.status == "error" and len(stub.body_ran) == 1 and port.seen == []
    assert {c.outcome.reason for c in run.calls if c.outcome} == {"tool_failed"}


def test_the_async_body_that_raises_is_raised_again_and_nothing_is_sent() -> None:
    port, run, stub = Port(), run_of(Port()), StubTool()
    stub.raises = RuntimeError("tool broke")
    (tool,) = verify_tools(run, [stub])
    with pytest.raises(RuntimeError, match="tool broke"):
        asyncio.run(tool.arun({"title": "x"}, tool_call_id="c1"))
    assert port.seen == [] and reason(run) == ("NOT_CHECKED", "tool_failed")


def test_a_repeat_of_an_unverified_write_is_refused_and_the_body_does_not_run() -> None:
    stub = StubTool()
    (tool,) = verify_tools(run_of(Port("NOT_FOUND")), [stub])
    tool.run({"title": "x"}, tool_call_id="c1")
    refused = tool.run({"title": "x"}, tool_call_id="c2")
    assert "create_page" in str(refused) and len(stub.body_ran) == 1


def test_a_refusal_for_a_tool_call_is_a_tool_message_when_langchain_is_there(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class ToolMessage:
        def __init__(self, *, content: str, tool_call_id: str, name: str, status: str) -> None:
            self.content, self.tool_call_id, self.name, self.status = (
                content,
                tool_call_id,
                name,
                status,
            )

    messages = type(sys)("langchain_core.messages")
    messages.ToolMessage = ToolMessage  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "langchain_core.messages", messages)
    (tool,) = verify_tools(run_of(Port("NOT_FOUND")), [StubTool()])
    tool.run({"title": "x"}, tool_call_id="c1")
    refused = tool.run({"title": "x"}, tool_call_id="c2")
    assert isinstance(refused, ToolMessage) and refused.tool_call_id == "c2"
    assert refused.status == "error" and "create_page" in refused.content


def test_arguments_that_a_graph_injects_do_not_make_a_repeat_look_new() -> None:
    stub = StubTool()
    (tool,) = verify_tools(run_of(Port("NOT_FOUND")), [stub])
    tool.run({"title": "x", "state": {"messages": 1}}, tool_call_id="c1")
    again = tool.run({"title": "x", "state": {"messages": 2}}, tool_call_id="c2")
    assert (
        "create_page" in str(again) and len(stub.body_ran) == 1
    )  # the state grew; the call did not


def test_the_map_reads_what_the_body_returned_not_the_message_text() -> None:
    port = Port()
    stub = StubTool("make_item", returns={"id": "page-1"})
    (tool,) = verify_tools(run_of(port), [stub])
    out = tool.run({"title": "x"}, tool_call_id="c1")  # the message content is the text form
    assert isinstance(out.content, str) and port.seen[0][0]["object"] == {"id": "page-1"}
    plain = tool.run({"title": "y"})  # no tool call id: the dict itself comes back, unchanged
    assert plain == {"id": "page-1"} and port.seen[1][0]["object"] == {"id": "page-1"}


def test_an_unmapped_tool_runs_unverified_or_is_refused_under_block() -> None:
    stub = StubTool("web_search")
    (free,) = verify_tools(run_of(Port()), [stub])
    assert free.run({"title": "x"}) == "made page" and len(stub.body_ran) == 1
    (blocked,) = verify_tools(run_of(Port(), unmapped="block"), [stub])
    assert "web_search" in blocked.run({"title": "x"}) and len(stub.body_ran) == 1


def test_a_tool_is_wrapped_once_per_run_and_never_for_two() -> None:
    run = run_of(Port())
    stub = StubTool()
    (tool,) = verify_tools(run, [stub])
    assert verify_tools(run, [tool]) == [tool]  # the same run: nothing to do
    with pytest.raises(ValueError, match="another run"):
        verify_tools(run_of(Port()), [tool])


def test_an_object_that_is_not_a_tool_is_returned_as_it_is() -> None:
    thing = object()
    assert verify_tools(run_of(Port()), [thing]) == [thing]


class ProviderTool:
    """A provider's built-in tool (bound with ``bind_tools``): a name, and nothing to wrap."""

    def __init__(self, name: Any) -> None:
        self.name = name


def test_a_provider_tool_is_refused_under_block_unless_it_is_read_only() -> None:
    # S1 of the gate of this PR (the same gap as #1916's): the provider runs these tools, so the
    # guard cannot refuse the call; under block the developer must say so, not be let down quietly.
    web = {"type": "web_search_preview"}
    named = {"name": "code_run", "type": "function"}
    for thing in (
        web,
        named,
        ProviderTool("search"),
        object(),
        {},
        {"type": 7},
        ProviderTool(None),
    ):
        with pytest.raises(ValueError, match="provider"):
            verify_tools(run_of(Port(), unmapped="block"), [thing])
    ro = run_of(Port(), unmapped="block", read_only=["web_search_preview", "code_run", "search"])
    assert verify_tools(ro, [web]) == [web]
    assert verify_tools(ro, [named]) == [named]  # `name` comes before `type`
    allow = run_of(Port(), unmapped="allow")
    assert verify_tools(allow, [web, object()])[0] is web  # the default allows it, as before
    assert verify_tools(run_of(Port(), unmapped="block"), []) == []


def test_the_provider_tool_message_names_it_without_control_characters() -> None:
    with pytest.raises(ValueError) as err:
        verify_tools(run_of(Port(), unmapped="block"), [{"type": "web\nsearch\x1b[31m"}])
    assert "\n" not in str(err.value) and "\x1b" not in str(err.value)


def test_a_provider_tool_never_hides_a_function_tool_next_to_it() -> None:
    stub = StubTool("create_page")
    run = run_of(Port(), unmapped="block", read_only=["web_search_preview"])
    wrapped = verify_tools(run, [{"type": "web_search_preview"}, stub])
    assert wrapped[0] == {"type": "web_search_preview"} and wrapped[1] is not stub


@pytest.mark.parametrize("junk", [None, 5, "x", [], {"title": 1}])
def test_hostile_input_never_raises_from_the_wrapper(junk: Any) -> None:
    stub = StubTool()
    (tool,) = verify_tools(run_of(Port()), [stub])
    tool.run(junk, tool_call_id="c1")  # the stub reports invalid input as an error message
    assert stub.body_ran == []


# --- the outer loop of §2.4 ---


class GraphRecursionError(Exception):  # LangGraph's recursion limit, by name
    pass


def test_the_outer_loop_continues_with_the_gates_message_then_ends_with_the_error() -> None:
    run = run_of(Port("NOT_FOUND"), max_gate_rounds=1)
    (tool,) = verify_tools(run, [StubTool()])
    turns: list[list[Any]] = []

    async def agent_run(messages: list[Any]) -> list[Any]:
        turns.append(messages)
        if len(turns) == 1:
            await tool.arun({"title": "x"}, tool_call_id="c1")
        return [*messages, ("assistant", "done")]

    with pytest.raises(LevyrailGateError, match="create_page: NOT_FOUND"):
        asyncio.run(run_with_gate(run, agent_run, [("user", "write it")]))
    assert len(turns) == 2
    assert turns[1][:2] == [("user", "write it"), ("assistant", "done")]  # the history goes on
    assert turns[1][2][0] == "user" and "create_page" in turns[1][2][1]


def test_the_outer_loop_returns_the_history_when_the_write_is_verified() -> None:
    run = run_of(Port())
    (tool,) = verify_tools(run, [StubTool()])

    async def agent_run(messages: list[Any]) -> list[Any]:
        await tool.arun({"title": "x"}, tool_call_id="c1")
        return [*messages, ("assistant", "done")]

    history = asyncio.run(run_with_gate(run, agent_run, [("user", "write it")]))
    assert history == [("user", "write it"), ("assistant", "done")]


def test_a_recursion_limit_that_ends_the_run_first_ends_with_the_gates_error() -> None:
    run = run_of(Port("NOT_FOUND"))
    (tool,) = verify_tools(run, [StubTool()])

    async def agent_run(messages: list[Any]) -> list[Any]:
        await tool.arun({"title": "x"}, tool_call_id="c1")
        raise GraphRecursionError("limit")

    with pytest.raises(LevyrailGateError, match="create_page: NOT_FOUND") as info:
        asyncio.run(run_with_gate(run, agent_run, [("user", "go")]))
    assert isinstance(info.value.__context__, GraphRecursionError)


def test_a_recursion_limit_after_a_verified_write_and_other_errors_pass_through() -> None:
    run = run_of(Port())
    (tool,) = verify_tools(run, [StubTool()])

    async def limited(messages: list[Any]) -> list[Any]:
        await tool.arun({"title": "x"}, tool_call_id="c1")
        raise GraphRecursionError("limit")

    with pytest.raises(GraphRecursionError):
        asyncio.run(run_with_gate(run, limited, []))

    async def broken(messages: list[Any]) -> list[Any]:
        raise KeyError("other")

    with pytest.raises(KeyError):
        asyncio.run(run_with_gate(run_of(Port("NOT_FOUND")), broken, []))


def test_the_example_of_the_guide_runs(monkeypatch: pytest.MonkeyPatch) -> None:
    from levyrail.verify_after import langchain as module

    guide = (Path(__file__).resolve().parents[1] / "VERIFY_AFTER.md").read_text("utf-8")
    block = next(b for b in re.findall(r"```python\n(.*?)```", guide, re.S) if "langchain" in b)
    run = run_of(Port())
    stub = StubTool()
    given: list[Any] = []
    real = module.verify_tools

    def spy(r: Any, tools: Any) -> list[Any]:
        given.extend(real(r, tools))  # what the example hands to the agent
        return list(given)

    monkeypatch.setattr(module, "verify_tools", spy)

    async def agent_run(messages: list[Any]) -> list[Any]:
        await given[0].arun({"title": "x"}, tool_call_id="c1")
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
    assert history[-1] == ("assistant", "done") and len(stub.body_ran) == 1


# --- the real LangChain (skipped where it is not installed) ---


def _lc() -> tuple[Any, Any]:
    tools = pytest.importorskip("langchain_core.tools")
    messages = pytest.importorskip("langchain_core.messages")
    return tools, messages


def _call(title: str = "Launch notes", cid: str = "call_1", **extra: Any) -> Any:
    return {
        "name": "create_page",
        "args": {"title": title, **extra},
        "id": cid,
        "type": "tool_call",
    }


def test_real_a_structured_tool_keeps_its_class_and_schema_and_gets_the_line() -> None:
    tools, messages = _lc()

    def create_page(title: str) -> str:
        """Create a page."""
        return f"page for {title}"

    real = tools.StructuredTool.from_function(create_page)
    port = Port()
    (tool,) = verify_tools(run_of(port), [real])
    assert isinstance(tool, tools.StructuredTool) and tool.args == real.args and tool is not real
    out = tool.invoke(_call())
    assert isinstance(out, messages.ToolMessage) and "[levyrail] VERIFIED" in out.content
    out2 = asyncio.run(tool.ainvoke(_call(title="Two", cid="call_2")))
    assert "[levyrail] VERIFIED" in out2.content and len(port.seen) == 2  # once per call
    direct = tool.run({"title": "Three"})  # an agent that calls run() directly is guarded too
    assert "[levyrail] VERIFIED" in direct and len(port.seen) == 3


def test_real_the_map_reads_the_dict_the_tool_returned() -> None:
    tools, _ = _lc()

    def make_item(title: str) -> dict[str, str]:
        """Make an item."""
        return {"id": "page-1", "title": title}

    real = tools.StructuredTool.from_function(make_item)
    port = Port()
    (tool,) = verify_tools(run_of(port), [real])
    tool.invoke({**_call(), "name": "make_item"})
    assert port.seen[0][0]["object"] == {"id": "page-1"}  # not the JSON text of the message


def test_real_a_tool_with_handled_errors_and_a_tool_with_bad_input_are_not_verified() -> None:
    tools, _ = _lc()

    def flaky(title: str) -> str:
        """Fails."""
        raise tools.ToolException("page service said no")

    real = tools.StructuredTool.from_function(flaky, name="create_page", handle_tool_error=True)
    port = Port()
    run = run_of(port)
    (tool,) = verify_tools(run, [real])
    assert "page service said no" in tool.run({"title": "x"})  # plain arguments: a bare string
    assert "[levyrail]" not in tool.invoke(_call()).content
    with pytest.raises(Exception, match="valid string"):  # validation fails before the body
        tool.invoke({**_call(cid="call_3"), "args": {"title": ["not", "text"]}})
    assert port.seen == []
    assert {(c.outcome.reason if c.outcome else None) for c in run.calls} == {"tool_failed"}


def test_real_arguments_injected_by_a_graph_do_not_reopen_the_repeat_guard() -> None:
    tools, _ = _lc()

    def create_page(title: str, state: Any) -> str:
        """Create a page."""
        return "made"

    # annotations are given as objects: LangChain reads them to tell the injected argument
    create_page.__annotations__ = {
        "title": str,
        "state": Annotated[dict[str, Any], tools.InjectedToolArg],
        "return": str,
    }
    real = tools.StructuredTool.from_function(create_page)
    (tool,) = verify_tools(run_of(Port("NOT_FOUND")), [real])
    first = tool.invoke(_call(state={"messages": 1}))
    again = tool.invoke(_call(cid="call_2", state={"messages": 2}))
    assert "made" in first.content and "made" not in again.content  # the second never ran


def test_real_a_refusal_for_a_tool_call_is_a_tool_message_and_a_double_wrap_is_harmless() -> None:
    tools, messages = _lc()

    def create_page(title: str) -> str:
        """Create a page."""
        return "made"

    real = tools.StructuredTool.from_function(create_page)
    run = run_of(Port("NOT_FOUND"))
    (tool,) = verify_tools(run, [real])
    assert verify_tools(run, [tool]) == [tool]
    tool.invoke(_call())
    refused = tool.invoke(_call(cid="call_9"))
    assert isinstance(refused, messages.ToolMessage) and refused.tool_call_id == "call_9"
    assert "already called" in refused.content


def test_real_a_tool_with_content_and_artifact_gives_the_map_both() -> None:
    tools, _ = _lc()

    def make_item(title: str) -> tuple[str, dict[str, str]]:
        """Make an item."""
        return f"made {title}", {"id": "page-7"}

    real = tools.StructuredTool.from_function(make_item, response_format="content_and_artifact")
    seen: list[Any] = []
    port = Port()

    def object_id(args: Any, result: Any) -> str:
        seen.append(result)
        return str(result[1]["id"])

    items = {
        "make_item": Tool(
            type="notion.create_page", expected=lambda a: {"title": a["title"]}, object_id=object_id
        )
    }
    run = create_verify_after(verifications=port, tools=items, now=lambda: NOW).run()
    (tool,) = verify_tools(run, [real])
    out = tool.invoke({**_call(), "name": "make_item"})
    assert seen == [("made Launch notes", {"id": "page-7"})]  # the tool's own return: a pair
    assert port.seen[0][0]["object"] == {"id": "page-7"} and out.artifact == {"id": "page-7"}
