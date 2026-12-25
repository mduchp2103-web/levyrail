"""A LangGraph ``interrupt()`` inside a mapped tool is a pause, not a failed tool (found by C16).

The pause is an exception (``GraphInterrupt``, matched by name as the recursion limit is). The call
stays unresolved, so the gate does not pass while it waits; the same call (tool, call id and
arguments) replaces it when the graph resumes and runs the tool again, from its start."""

from __future__ import annotations

import asyncio
import contextlib
from typing import Any

import pytest

from levyrail.verify_after import LevyrailGateError, Refusal, create_verify_after
from levyrail.verify_after.langchain import run_with_gate, verify_tools
from test_verify_after_langchain import NOW, TOOLS, Port, StubTool, run_of


class GraphBubbleUp(Exception):  # LangGraph's base of the pause, by name
    pass


class GraphInterrupt(GraphBubbleUp):
    pass


class NodeInterrupt(GraphInterrupt):
    pass


class PausingTool(StubTool):
    """``interrupt("approve?")`` before the write: the first run pauses, the next resumes."""

    def __init__(self, pauses: int = 1, error: type[BaseException] = GraphInterrupt) -> None:
        super().__init__()
        self.pauses = pauses
        self.error = error

    def _run(self, title: str, run_manager: Any = None) -> Any:
        if self.pauses > 0:
            self.pauses -= 1
            raise self.error("approve?")
        return super()._run(title, run_manager)


def call(
    tool: Any, title: str = "x", call_id: str | None = "c1", *, use_async: bool = False
) -> Any:
    if use_async:
        return asyncio.run(tool.arun({"title": title}, tool_call_id=call_id))
    return tool.run({"title": title}, tool_call_id=call_id)


@pytest.mark.parametrize("use_async", [False, True])
@pytest.mark.parametrize("error", [GraphInterrupt, NodeInterrupt])
def test_the_approved_write_runs_and_is_verified_when_the_graph_resumes(
    use_async: bool, error: type[BaseException]
) -> None:
    port = Port()
    run = run_of(port)
    inner = PausingTool(error=error)
    (tool,) = verify_tools(run, [inner])
    with pytest.raises(error):
        call(tool, use_async=use_async)
    assert inner.body_ran == [] and port.seen == []  # nothing was written, nothing was sent
    call(tool, use_async=use_async)  # the resume: the same call again, from its start
    assert inner.body_ran == [{"title": "x"}]
    assert len(port.seen) == 1
    assert len(run.calls) == 1  # the paused entry was replaced, not kept beside the new one
    assert run.calls[0].outcome is not None and run.calls[0].outcome.state == "VERIFIED"
    assert run.gate().passed


def test_the_gate_does_not_pass_while_the_call_waits_and_it_is_not_a_tool_failure() -> None:
    run = run_of(Port())
    (tool,) = verify_tools(run, [PausingTool()])
    with pytest.raises(GraphInterrupt):
        call(tool)
    (paused,) = run.calls
    assert paused.outcome is None or paused.outcome.state == "READING"
    assert paused.outcome is None or paused.outcome.reason != "tool_failed"
    gate = run.gate(can_continue=False)
    assert not gate.passed and gate.exhausted
    with pytest.raises(LevyrailGateError):
        run.finish()


def test_a_paused_call_is_replaced_only_by_the_same_call() -> None:
    port = Port()
    run = run_of(port)
    (tool,) = verify_tools(run, [PausingTool(pauses=1)])
    with pytest.raises(GraphInterrupt):
        call(tool, "x", "c1")
    # another call id with the same arguments is a repeat of a call that is not confirmed: refused
    refused = call(tool, "x", "c2")
    assert "already called" in str(getattr(refused, "content", refused))
    assert [c.call_id for c in run.calls] == ["c1"] and port.seen == []
    assert not run.gate(can_continue=False).passed
    call(tool, "x", "c1")  # the paused one resumes
    assert [c.call_id for c in run.calls] == ["c1"] and run.gate().passed


def test_a_resume_with_other_arguments_leaves_the_paused_call_unresolved() -> None:
    run = run_of(Port())
    (tool,) = verify_tools(run, [PausingTool(pauses=1)])
    with pytest.raises(GraphInterrupt):
        call(tool, "x", "c1")
    call(tool, "y", "c1")
    assert len(run.calls) == 2
    assert not run.gate(can_continue=False).passed  # the first is still waiting: not confirmed


def test_two_pauses_in_a_row_are_still_one_entry() -> None:
    run = run_of(Port())
    (tool,) = verify_tools(run, [PausingTool(pauses=2)])
    for _ in range(2):
        with pytest.raises(GraphInterrupt):
            call(tool)
    assert len(run.calls) == 1
    call(tool)
    assert len(run.calls) == 1 and run.gate().passed


def test_a_pause_without_a_call_id_resumes_as_the_same_call() -> None:
    run = run_of(Port())
    (tool,) = verify_tools(run, [PausingTool()])
    with pytest.raises(GraphInterrupt):
        call(tool, call_id=None)
    call(tool, call_id=None)
    assert len(run.calls) == 1 and run.gate().passed


def test_a_verified_call_is_still_not_replayed_by_a_repeat() -> None:
    port = Port()
    run = run_of(port)
    inner = PausingTool(pauses=0)
    (tool,) = verify_tools(run, [inner])
    call(tool)
    call(
        tool
    )  # a repeat of a VERIFIED call is allowed (as before: the guard refuses only the rest)
    assert len(inner.body_ran) == 2


def test_a_tool_that_fails_after_a_pause_is_a_failure_and_still_refuses_a_repeat() -> None:
    run = run_of(Port())
    inner = PausingTool(pauses=1)
    (tool,) = verify_tools(run, [inner])
    with pytest.raises(GraphInterrupt):
        call(tool)
    tool.raises = RuntimeError("boom")  # (the wrapper holds a copy) the resumed run fails
    with pytest.raises(RuntimeError):
        call(tool)
    (only,) = run.calls
    assert only.outcome is not None and only.outcome.reason == "tool_failed"
    refused = call(tool)  # the repeat guard refuses a failed call
    assert "already called" in str(getattr(refused, "content", refused))


def test_an_other_exception_is_still_a_failed_tool() -> None:
    run = run_of(Port())
    (tool,) = verify_tools(run, [PausingTool(error=RuntimeError)])
    with pytest.raises(RuntimeError):
        call(tool)
    (only,) = run.calls
    assert only.outcome is not None and only.outcome.reason == "tool_failed"


def test_an_exception_that_only_looks_like_a_pause_by_a_substring_is_a_failure() -> None:
    class NotAGraphInterruptHere(Exception):
        pass

    run = run_of(Port())
    (tool,) = verify_tools(run, [PausingTool(error=NotAGraphInterruptHere)])
    with pytest.raises(NotAGraphInterruptHere):
        call(tool)
    assert run.calls[0].outcome is not None and run.calls[0].outcome.reason == "tool_failed"


def test_the_outer_loop_with_a_pause_is_not_a_pass() -> None:
    run = create_verify_after(
        verifications=Port(), tools={"create_page": TOOLS["create_page"]}, now=lambda: NOW
    ).run()
    (tool,) = verify_tools(run, [PausingTool()])

    async def agent_run(messages: list[Any]) -> list[Any]:
        await tool.arun({"title": "x"}, tool_call_id="c1")  # raises the pause
        return messages

    with pytest.raises(GraphInterrupt):
        asyncio.run(run_with_gate(run, agent_run, [("user", "go")]))
    assert not run.gate(can_continue=False).passed


def test_a_paused_call_is_not_replaced_by_another_tool_with_the_same_id_and_arguments() -> None:
    run = run_of(Port())
    first = run.start("create_page", {"title": "x"}, call_id="c1")
    assert not isinstance(first, Refusal) and first is not None
    run.pause(first)
    second = run.start("make_item", {"title": "x"}, call_id="c1")
    assert second is not None and not isinstance(second, Refusal)
    assert [c.tool for c in run.calls] == ["create_page", "make_item"]


def test_before_replaces_a_paused_call_too_and_a_started_call_cannot_be_paused() -> None:
    run = run_of(Port())
    first = run.start("create_page", {"title": "x"}, call_id="c1")
    assert first is not None and not isinstance(first, Refusal)
    run.pause(first)
    again = run.before("create_page", {"title": "x"}, call_id="c1")
    assert again is not None and run.calls == [again]
    run.tool_failed(again)  # a call that tool_failed has been taken: a pause no longer changes it
    run.pause(again)
    assert not again.paused


def test_a_paused_call_that_then_ran_and_is_not_confirmed_is_not_replaced_by_a_repeat() -> None:
    # the tool ran after the approval and `after` took it: it is no longer waiting (rule 5)
    run = run_of(Port("NOT_FOUND"))
    first = run.start("create_page", {"title": "x"}, call_id="c1")
    assert first is not None and not isinstance(first, Refusal)
    run.pause(first)
    run.after(first, "made page")
    assert not first.paused
    again = run.start("create_page", {"title": "x"}, call_id="c1")
    assert isinstance(again, Refusal)
    assert run.calls == [first] and first.outcome is not None and first.outcome.state == "NOT_FOUND"
    assert isinstance(run.start("create_page", {"title": "x"}), Refusal)  # no id: a repeat too
    assert len(run.calls) == 1


def test_a_graph_that_returns_with_a_call_waiting_is_returned_without_a_gate() -> None:
    # `graph.invoke` does not raise on `interrupt()`: it returns the state; the call is waiting
    run = run_of(Port())
    inner = PausingTool()
    (tool,) = verify_tools(run, [inner])
    gates: list[Any] = []

    async def agent_run(messages: list[Any]) -> list[Any]:
        with contextlib.suppress(GraphInterrupt):  # the graph hands back its state instead
            await tool.arun({"title": "x"}, tool_call_id="c1")
        gates.append(len(messages))
        return [*messages, ("assistant", "waiting")]

    history = asyncio.run(run_with_gate(run, agent_run, [("user", "go")]))
    assert history[-1] == ("assistant", "waiting") and gates == [1]  # one turn, no gate message
    assert run.gate_result is None  # the gate was not evaluated
    # the resume goes through the same loop: the call is replaced, verified, and the gate passes
    history = asyncio.run(run_with_gate(run, agent_run, [("user", "resume")]))
    assert run.gate_result is not None and run.gate_result.passed
    assert len(run.calls) == 1


def test_a_stale_paused_call_does_not_turn_the_gate_off_for_a_later_turn() -> None:
    # C7's S1: a call paused in turn 1 and never resumed (the graph resumed with other arguments)
    # leaves `paused` set; a later turn that paused nothing must still meet the gate, which fails
    # closed on the unresolved call
    run = run_of(Port())
    inner = PausingTool()
    (tool,) = verify_tools(run, [inner])
    titles = iter(["x", "y"])

    async def agent_run(messages: list[Any]) -> list[Any]:
        with contextlib.suppress(GraphInterrupt):
            await tool.arun({"title": next(titles, "y")}, tool_call_id="c1")
        return [*messages, ("assistant", "done")]

    asyncio.run(run_with_gate(run, agent_run, [("user", "go")]))  # turn 1 pauses on x: no gate
    assert run.gate_result is None
    with pytest.raises(LevyrailGateError):  # resumed with y: x stays paused, the gate does not pass
        asyncio.run(run_with_gate(run, agent_run, [("user", "resume")]))
    assert run.gate_result is not None and not run.gate_result.passed
    # the run ended with that error (#2246): a pause leaves it open, a gate result closes it
    with pytest.raises(RuntimeError):
        asyncio.run(run_with_gate(run, agent_run, [("user", "again")]))
