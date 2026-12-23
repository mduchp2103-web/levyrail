"""ADR-033 §2.1 and §2.4, the Claude Agent SDK hooks, against hook inputs shaped like the SDK's."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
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


def test_a_failed_tool_sends_nothing_and_the_gate_does_not_pass() -> None:
    port = Port()
    h = hooks_of(port, max_gate_rounds=0)
    args = {"title": "x"}
    call(h.pre_tool_use, pre("create_page", args))
    assert call(h.post_tool_use_failure, {**post("create_page", args), "error": "boom"}) == {}
    assert port.seen == []
    assert call(h.post_tool_use, post("create_page", args)) == {}  # nothing is left to verify
    with pytest.raises(LevyrailGateError):
        h.finish()


def test_a_call_without_a_tool_use_id_is_never_confirmed() -> None:
    port = Port()
    h = hooks_of(port, max_gate_rounds=0)
    args = {"title": "x"}
    assert call(h.pre_tool_use, {**pre("create_page", args), "tool_use_id": None}, None) == {}
    assert port.seen == []
    with pytest.raises(LevyrailGateError):
        h.finish()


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


def test_the_hooks_option_lists_four_hooks_of_the_sdk() -> None:
    sdk = pytest.importorskip("claude_agent_sdk")
    h = hooks_of(Port())
    opts = h.hooks()
    assert sorted(opts) == ["PostToolUse", "PostToolUseFailure", "PreToolUse", "Stop"]
    assert all(
        isinstance(m, sdk.HookMatcher) and len(m.hooks) == 1 for v in opts.values() for m in v
    )
    assert repr(h).startswith("ClaudeAgentHooks(Run(")


def test_the_example_of_the_guide_builds_the_options() -> None:
    import re
    from pathlib import Path

    pytest.importorskip("claude_agent_sdk")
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
