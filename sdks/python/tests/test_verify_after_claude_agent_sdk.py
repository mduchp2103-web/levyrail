"""ADR-033 §2.1 and §2.4, the Claude Agent SDK hooks, against hook inputs shaped like the SDK's."""

from __future__ import annotations

import asyncio
import sys
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

import pytest

from levyrail.verify_after import LevyrailGateError, Tool, create_verify_after
from levyrail.verify_after.claude_agent_sdk import ClaudeAgentHooks, claude_agent_hooks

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


def hooks_of(port: Port, **kw: Any) -> ClaudeAgentHooks:
    run = create_verify_after(verifications=port, tools=TOOLS, now=lambda: NOW, **kw).run()
    return claude_agent_hooks(run)


def pre(name: str, args: Any, tid: str = "toolu_1") -> dict[str, Any]:
    return {
        "hook_event_name": "PreToolUse",
        "tool_name": name,
        "tool_input": args,
        "tool_use_id": tid,
    }


def post(name: str, args: Any, tid: str = "toolu_1") -> dict[str, Any]:
    return {
        "hook_event_name": "PostToolUse",
        "tool_name": name,
        "tool_input": args,
        "tool_response": {"id": "page-1"},
        "tool_use_id": tid,
    }


def call(hook: Any, data: dict[str, Any], tid: str | None = "toolu_1") -> Any:
    return asyncio.run(hook(data, tid, {"signal": None}))


def write(h: ClaudeAgentHooks, title: str = "Launch notes", tid: str = "toolu_1") -> Any:
    args = {"title": title}
    assert call(h.pre_tool_use, pre("create_page", args, tid), tid) == {}
    return call(h.post_tool_use, post("create_page", args, tid), tid)


def test_a_verified_write_gives_the_model_the_line_and_the_stop_goes_through() -> None:
    port = Port()
    h = hooks_of(port)
    out = write(h)
    ctx = out["hookSpecificOutput"]
    assert ctx["hookEventName"] == "PostToolUse"
    assert ctx["additionalContext"].startswith("[levyrail] VERIFIED notion.create_page")
    assert port.seen[0][0]["external"]["action_id"] == "toolu_1"  # the SDK's tool-use id
    assert call(h.stop, {"hook_event_name": "Stop", "stop_hook_active": False}, None) == {}
    assert h.finish().passed


def test_a_write_that_is_not_there_blocks_the_stop_then_ends_with_the_error() -> None:
    h = hooks_of(Port("NOT_FOUND"), max_gate_rounds=1)
    out = write(h)
    assert out["hookSpecificOutput"]["additionalContext"].startswith("[levyrail] NOT_FOUND ")
    stop = {"hook_event_name": "Stop", "stop_hook_active": False}
    blocked = call(h.stop, stop, None)
    assert blocked["decision"] == "block" and "create_page" in blocked["reason"]
    assert call(h.stop, {**stop, "stop_hook_active": True}, None) == {}  # no round left
    with pytest.raises(LevyrailGateError, match="create_page: NOT_FOUND"):
        h.finish()


def test_an_unmapped_tool_is_denied_when_unmapped_is_block() -> None:
    h = hooks_of(Port(), unmapped="block")
    out = call(h.pre_tool_use, pre("Bash", {"command": "ls"}))
    spec = out["hookSpecificOutput"]
    assert spec["permissionDecision"] == "deny" and "Bash" in spec["permissionDecisionReason"]
    assert call(hooks_of(Port()).pre_tool_use, pre("Bash", {"command": "ls"})) == {}  # allow


def test_a_repeat_of_an_unverified_write_is_denied_and_a_verified_one_is_not() -> None:
    h = hooks_of(Port("NOT_FOUND"))
    write(h)
    again = call(
        h.pre_tool_use, pre("create_page", {"title": "Launch notes"}, "toolu_2"), "toolu_2"
    )
    assert again["hookSpecificOutput"]["permissionDecision"] == "deny"
    good = hooks_of(Port())
    write(good)
    assert call(good.pre_tool_use, pre("create_page", {"title": "Launch notes"}, "toolu_2")) == {}


def test_a_failed_tool_sends_nothing_and_the_gate_does_not_pass() -> None:
    port = Port()
    h = hooks_of(port, max_gate_rounds=0)
    args = {"title": "x"}
    call(h.pre_tool_use, pre("create_page", args))
    assert call(h.post_tool_use_failure, {**post("create_page", args), "error": "boom"}) == {}
    assert port.seen == []
    outcome = h.run.calls[0].outcome
    assert outcome is not None and (outcome.state, outcome.reason) == ("NOT_CHECKED", "tool_failed")
    assert call(h.post_tool_use, post("create_page", args)) == {}  # nothing is left to verify
    with pytest.raises(LevyrailGateError):
        h.finish()


def test_a_call_without_a_tool_use_id_is_never_confirmed() -> None:
    port = Port()
    h = hooks_of(port, max_gate_rounds=0)
    args = {"title": "x"}
    assert call(h.pre_tool_use, {**pre("create_page", args), "tool_use_id": None}, None) == {}
    # the result arrives without an id as well: it cannot be paired, so nothing is sent
    assert call(h.post_tool_use, {**post("create_page", args), "tool_use_id": None}, None) == {}
    assert port.seen == []
    outcome = h.run.calls[0].outcome
    assert outcome is not None and (outcome.state, outcome.reason) == ("NOT_CHECKED", "tool_failed")
    with pytest.raises(LevyrailGateError):
        h.finish()


def test_the_pre_hook_fails_closed_when_the_guard_raises() -> None:
    ticks = iter([NOW])

    def now() -> float:  # the second call raises, as a broken clock or a bug would
        return next(ticks)

    run = create_verify_after(verifications=Port(), tools=TOOLS, now=now).run()
    h = claude_agent_hooks(run)
    assert call(h.pre_tool_use, pre("create_page", {"title": "One"}, "a"), "a") == {}
    out = call(h.pre_tool_use, pre("create_page", {"title": "Two"}, "b"), "b")
    spec = out["hookSpecificOutput"]
    assert (
        spec["permissionDecision"] == "deny"
        and "could not check" in spec["permissionDecisionReason"]
    )


def test_the_requests_say_where_they_come_from() -> None:
    port = Port()
    write(hooks_of(port))
    assert port.seen[0][0]["external"]["source"] == "claude_agent_sdk"


def test_a_subagents_writes_are_guarded_but_never_count_for_this_run() -> None:
    port = Port()
    h = hooks_of(port, unmapped="block", max_gate_rounds=0)
    inside = {"agent_id": "sub-1", "agent_type": "general-purpose"}
    args = {"title": "from the subagent"}
    assert call(h.pre_tool_use, {**pre("create_page", args), **inside}) == {}
    assert call(h.post_tool_use, {**post("create_page", args), **inside}) == {}
    assert port.seen == [] and h.run.calls == []  # not recorded, not verified
    with pytest.raises(LevyrailGateError):  # so it does not satisfy the gate of this run
        h.finish()
    # the guard still applies inside the subagent
    out = call(h.pre_tool_use, {**pre("Bash", {"command": "ls"}), **inside})
    assert out["hookSpecificOutput"]["permissionDecision"] == "deny"
    write(h)  # the main agent's own write is recorded and verified
    again = {**pre("create_page", {"title": "Launch notes"}, "toolu_9"), **inside}
    assert call(h.pre_tool_use, again, "toolu_9") == {}  # a verified write may be repeated
    assert h.finish().passed


def test_a_subagent_may_not_repeat_an_unverified_write_of_the_main_agent() -> None:
    h = hooks_of(Port("NOT_FOUND"))
    write(h)
    data = {**pre("create_page", {"title": "Launch notes"}, "toolu_7"), "agent_id": "sub-1"}
    out = call(h.pre_tool_use, data, "toolu_7")
    assert out["hookSpecificOutput"]["permissionDecision"] == "deny"


def test_two_parallel_writes_are_paired_by_their_tool_use_ids() -> None:
    port = Port()
    h = hooks_of(port)
    for tid, title in (("toolu_a", "One"), ("toolu_b", "Two")):
        call(h.pre_tool_use, pre("create_page", {"title": title}, tid), tid)
    for tid, title in (("toolu_b", "Two"), ("toolu_a", "One")):  # results arrive in the other order
        call(h.post_tool_use, post("create_page", {"title": title}, tid), tid)
    assert [b["expected"]["title"] for b, _ in port.seen] == ["Two", "One"]
    assert [b["external"]["action_id"] for b, _ in port.seen] == ["toolu_b", "toolu_a"]


@pytest.mark.parametrize("junk", [None, 5, "x", [], {"tool_name": 5}])
def test_hostile_hook_input_never_raises(junk: Any) -> None:
    h = hooks_of(Port())
    for hook in (h.pre_tool_use, h.post_tool_use, h.post_tool_use_failure):
        assert isinstance(call(hook, junk, None), dict)


@dataclass
class StubMatcher:  # the fields of the SDK's HookMatcher that the adapter sets
    matcher: str | None = None
    hooks: list[Any] = field(default_factory=list)
    timeout: float | None = None
    on_failure: str | None = None


def test_the_hooks_option_wires_each_event_to_its_hook(monkeypatch: pytest.MonkeyPatch) -> None:
    stub = type(sys)("claude_agent_sdk")
    stub.HookMatcher = StubMatcher  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "claude_agent_sdk", stub)
    h = hooks_of(Port())
    opts = h.hooks()
    assert sorted(opts) == ["PostToolUse", "PostToolUseFailure", "PreToolUse", "Stop"]
    wired = {event: (m.hooks, m.timeout, m.on_failure) for event, [m] in opts.items()}
    assert wired == {
        "PreToolUse": ([h.pre_tool_use], 10.0, "block"),  # a failure of this hook blocks the tool
        "PostToolUse": ([h.post_tool_use], 120.0, None),
        "PostToolUseFailure": ([h.post_tool_use_failure], 120.0, None),
        "Stop": ([h.stop], 300.0, None),
    }
    assert repr(h).startswith("ClaudeAgentHooks(Run(")


def _real_sdk() -> Any:
    sdk = pytest.importorskip("claude_agent_sdk")
    if "on_failure" not in getattr(sdk.HookMatcher, "__dataclass_fields__", {}):
        pytest.skip("claude-agent-sdk older than 0.2.204")
    return sdk


def test_the_hooks_option_is_accepted_by_the_real_sdk() -> None:
    sdk = _real_sdk()
    opts = hooks_of(Port()).hooks()
    assert all(isinstance(m, sdk.HookMatcher) for v in opts.values() for m in v)
    assert opts["PreToolUse"][0].on_failure == "block"


def test_the_example_of_the_guide_builds_the_options() -> None:
    import re
    from pathlib import Path

    _real_sdk()
    guide = (Path(__file__).resolve().parents[1] / "VERIFY_AFTER.md").read_text("utf-8")
    block = next(b for b in re.findall(r"```python\n(.*?)```", guide, re.S) if "claude_agent" in b)
    run = create_verify_after(verifications=Port(), tools=TOOLS).run()
    step = run.start("create_page", {"title": "t"})
    assert step is not None and not hasattr(step, "kind")
    run.after(step, {})  # a session that wrote one verified page
    scope: dict[str, Any] = {
        "verify": type("V", (), {"run": lambda self, **kw: run})(),
        "session_id": "s",
    }
    exec(compile(block, "VERIFY_AFTER.md", "exec"), scope)  # noqa: S102 (our own guide)
    assert sorted(scope["options"].hooks) == [
        "PostToolUse",
        "PostToolUseFailure",
        "PreToolUse",
        "Stop",
    ]
