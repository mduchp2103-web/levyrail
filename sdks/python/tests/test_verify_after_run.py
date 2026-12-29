"""ADR-033 §2.2 to §2.4, the run handle: tests 1, 7 to 10, 12 to 16.

They run against a recorded fake of the two verification routes (the port), as ADR-033 §4 asks.
"""

from __future__ import annotations

import asyncio
import re
import threading
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

import pytest

from levyrail.errors import LevyrailError, LevyrailNetworkError
from levyrail.verify_after import _run as r
from levyrail.verify_after._run import Run, Tool
from levyrail.verify_after._text import Outcome

VID = "3f2c9d1e-5b7a-4c80-9a21-0d4e6f8a1b23"
NOW = 1_766_480_000_123.0  # 2025-12-23T08:53:20.123Z


def verified(vid: str = VID) -> dict[str, Any]:
    return {"verification_id": vid, "state": "done", "verdict": "VERIFIED", "code": None}


@dataclass
class FakePort:
    """Answers from a script and keeps what it saw (a recorded fake of POST /v1/verifications)."""

    script: list[Any] = field(default_factory=list)
    seen: list[tuple[dict[str, Any], str]] = field(default_factory=list)
    threads: list[int] = field(default_factory=list)

    def create(self, body: Mapping[str, Any], *, idempotency_key: str) -> Mapping[str, Any]:
        self.seen.append((dict(body), idempotency_key))
        self.threads.append(threading.get_ident())
        step = self.script.pop(0) if self.script else verified(str(uuid.uuid4()))
        if isinstance(step, BaseException):
            raise step
        return step

    def get(self, verification_id: str) -> Mapping[str, Any]:  # not used by the run handle
        raise AssertionError(verification_id)


TOOLS = {
    "create_page": Tool(
        type="notion.create_page",
        expected=lambda args: {"title": args["title"]},
        object_id=lambda args, result: result["id"],
        account=lambda ctx: ctx.get("notion"),
    ),
    "update_page": Tool(type="notion.update_page", expected=lambda a, r: {"page": a["id"]}),
}


def make(
    port: FakePort | None = None,
    tools: Mapping[str, Tool] | None = None,
    *,
    run_id: str = "run-1",
    context: Any = None,
    source: str = "sdk_python",
    unmapped: str = "allow",
    read_only: frozenset[str] = frozenset(),
    margin: float = 60_000,
    wait_ms: float = 10_000,
    now: Callable[[], float] = lambda: NOW,
) -> tuple[Run, FakePort]:
    port = port or FakePort()
    run = Run(
        port=port,
        tools=tools or TOOLS,
        run_id=run_id,
        context=context if context is not None else {},
        source=source,
        unmapped=unmapped,
        read_only=read_only,
        since_margin_ms=margin,
        wait_ms=wait_ms,
        now=now,
    )
    return run, port


def go(run: Run, tool: str = "create_page", title: str = "Launch notes", **kw: Any) -> r.Call:
    call = run.before(tool, {"title": title}, **kw)
    assert call is not None
    run.after(call, {"id": "page-1"})
    return call


def test_1_a_verified_call_is_one_post_and_one_line() -> None:
    run, port = make(FakePort([verified()]))
    call = go(run, call_id="toolu_01")
    assert len(port.seen) == 1
    assert run.line(call) == f"[levyrail] VERIFIED notion.create_page (verification {VID})."
    # the call has no verdict until the answer: the answer here is the fake's own
    assert call.outcome is not None and call.outcome.verification_id is not None


def test_the_body_is_adr_032s_and_holds_no_tenant() -> None:
    run, port = make(context={"notion": "acct-A"}, source="langchain")
    go(run, call_id="toolu_01", trace_id="4bf92f3577b34da6a3ce929d0e0e4736")
    body, key = port.seen[0]
    assert body == {
        "type": "notion.create_page",
        "expected": {"title": "Launch notes"},
        "object": {"id": "page-1"},
        "account": "acct-A",
        "since": "2025-12-23T08:52:20.123Z",
        "tier": "lite",
        "wait": "sync",
        "external": {
            "source": "langchain",
            "action_id": "toolu_01",
            "trace_id": "4bf92f3577b34da6a3ce929d0e0e4736",
        },
    }
    assert re.fullmatch(r"lr-va-[0-9a-f]{64}", key)
    assert not {"org", "org_id", "client", "client_id", "agent", "agent_id"} & set(body)


def test_15_the_call_id_is_the_frameworks_or_a_uuid_and_a_bad_trace_id_is_absent() -> None:
    run, port = make()
    go(run, call_id="not ascii é")
    go(run, trace_id="not-a-trace-id")
    first, second = port.seen[0][0]["external"], port.seen[1][0]["external"]
    assert str(uuid.UUID(first["action_id"])) == first["action_id"]
    assert "trace_id" not in second


def test_wait_zero_asks_for_an_async_answer() -> None:
    run, port = make(wait_ms=0)
    go(run)
    assert port.seen[0][0]["wait"] == "async"


def test_the_account_is_absent_when_the_context_gives_none() -> None:
    run, port = make(context={})
    go(run)
    assert "account" not in port.seen[0][0]


def test_a_202_leaves_the_call_reading_with_its_id() -> None:
    run, _ = make(FakePort([{"verification_id": VID, "state": "reading", "verdict": None}]))
    call = go(run)
    assert call.outcome == Outcome("READING", VID)
    assert run.line(call).startswith("[levyrail] NOT CONFIRMED notion.create_page:")


@pytest.mark.parametrize("verdict", ["MISMATCH", "NOT_FOUND", "PENDING", "UNVERIFIABLE"])
def test_the_other_verdicts_are_kept_with_their_codes(verdict: str) -> None:
    answer = {"verification_id": VID, "verdict": verdict, "code": "title", "failed": "title"}
    run, _ = make(FakePort([answer]))
    call = go(run)
    assert call.outcome == Outcome(verdict, VID, code="title", failed="title")


@pytest.mark.parametrize(
    "answer",
    [
        None,
        [],
        "VERIFIED",
        {},
        {"verdict": "VERIFIED"},
        {"verification_id": VID, "verdict": "PASSED"},
        {"verification_id": VID, "verdict": None, "state": "done"},
        {"verification_id": "x y z", "verdict": "VERIFIED"},
        {"verification_id": VID, "verdict": ["VERIFIED"]},
    ],
)
def test_an_answer_that_is_not_a_verdict_is_rejected_and_never_passes(answer: object) -> None:
    run, _ = make(FakePort([answer]))
    call = go(run)
    assert call.outcome == Outcome("NOT_CHECKED", reason="rejected", code="invalid_response")


def err(status: int, code: str) -> LevyrailError:
    return LevyrailError(status=status, code=code, retryable=False, attempts=1)


@pytest.mark.parametrize(
    ("failure", "reason", "code"),
    [
        (err(400, "validation_failed"), "rejected", "validation_failed"),
        (err(401, "unauthorized"), "unauthorized", "unauthorized"),
        (err(403, "forbidden_scope"), "unauthorized", "forbidden_scope"),
        (err(403, "insufficient_role"), "unauthorized", "insufficient_role"),
        (err(404, "not_found"), "rejected", "not_found"),
        (err(409, "idempotency_key_mismatch"), "rejected", "idempotency_key_mismatch"),
        (err(422, "invalid_since"), "rejected", "invalid_since"),
        (err(422, "object_required"), "rejected", "object_required"),
        (err(422, "sandbox_not_verifiable"), "rejected", "sandbox_not_verifiable"),
        (err(429, "quota_exceeded"), "quota_exceeded", "quota_exceeded"),
        (err(429, "rate_limited"), "rate_limited", "rate_limited"),
        (err(503, "service_unavailable"), "levyrail_unavailable", None),
        (err(418, "teapot"), "rejected", "teapot"),
        (
            LevyrailNetworkError(timed_out=True, outcome_unknown=True, attempts=3),
            "levyrail_unavailable",
            None,
        ),
        (ConnectionResetError(), "levyrail_unavailable", None),
        (RuntimeError("a bug"), "rejected", "client_error"),
    ],
)
def test_8_each_failure_is_not_checked_with_its_reason_and_never_raises(
    failure: BaseException, reason: str, code: str | None
) -> None:
    run, port = make(FakePort([failure]))
    call = go(run)
    assert call.outcome is not None
    assert (call.outcome.state, call.outcome.reason, call.outcome.code) == (
        "NOT_CHECKED",
        reason,
        code,
    )
    assert len(port.seen) == 1  # the core sent once: the SDK's own retry rule is the SDK's


def test_7_the_tool_runs_once_and_a_failed_send_does_not_run_it_again() -> None:
    runs = 0

    def tool() -> dict[str, str]:
        nonlocal runs
        runs += 1
        return {"id": "page-1"}

    run, port = make(
        FakePort([LevyrailNetworkError(timed_out=False, outcome_unknown=True, attempts=3)])
    )
    call = run.before("create_page", {"title": "t"})
    assert call is not None
    run.after(call, tool())
    assert runs == 1 and len(port.seen) == 1


def test_9_a_map_that_throws_or_returns_nothing_sends_no_post() -> None:
    def boom(args: Any) -> Mapping[str, Any]:
        raise ValueError("bad")

    def bad_account(ctx: Any) -> Any:
        return 5

    tools = {
        "boom": Tool(type="notion.create_page", expected=boom),
        "none": Tool(type="notion.create_page", expected=lambda a: None),  # type: ignore[arg-type,return-value]
        "noid": Tool(type="notion.create_page", expected=lambda a: {}, object_id=lambda a, r: None),
        "badacct": Tool(type="notion.create_page", expected=lambda a: {}, account=bad_account),
    }
    run, port = make(tools=tools)
    for name in tools:
        call = run.before(name, {})
        assert call is not None
        run.after(call, {})
        assert call.outcome == Outcome("NOT_CHECKED", reason="map_error"), name
    assert port.seen == []


def test_9_a_tool_that_threw_sends_no_post_and_is_tool_failed() -> None:
    run, port = make()
    call = run.before("create_page", {"title": "t"})
    assert call is not None
    run.tool_failed(call)
    assert call.outcome == Outcome("NOT_CHECKED", reason="tool_failed")
    assert port.seen == []


def test_10_an_unmapped_tool_is_blocked_unless_read_only_and_allowed_by_default() -> None:
    run, _ = make(unmapped="block", read_only=frozenset({"search"}))
    refusal = run.check_tool("delete_all", {})
    assert refusal is not None and refusal.kind == "blocked" and "delete_all" in refusal.message
    assert run.check_tool("search", {}) is None
    assert run.check_tool("create_page", {"title": "t"}) is None
    allow, _ = make()
    assert allow.check_tool("delete_all", {}) is None
    assert allow.before("delete_all", {}) is None  # unmapped: nothing is recorded
    assert allow.calls == []


def test_4_after_a_call_that_is_not_verified_the_same_call_is_refused() -> None:
    run, port = make(
        FakePort([{"verification_id": VID, "verdict": "NOT_FOUND", "code": "page_not_found"}])
    )
    go(run)
    refusal = run.check_tool("create_page", {"title": "Launch notes"})
    assert refusal is not None and refusal.kind == "repeat"
    assert "Do not call it again" in refusal.message and "Launch notes" not in refusal.message
    assert run.check_tool("create_page", {"title": "Other"}) is None  # exact arguments only
    assert len(port.seen) == 1


def test_a_verified_call_may_be_repeated_and_so_may_a_tool_that_allows_it() -> None:
    run, _ = make()
    go(run)
    assert run.check_tool("create_page", {"title": "Launch notes"}) is None
    loose = {"t": Tool(type="notion.create_page", expected=lambda a: {}, allow_repeat=True)}
    run2, _ = make(FakePort([{"verification_id": VID, "verdict": "NOT_FOUND"}]), tools=loose)
    call = run2.before("t", {})
    assert call is not None
    run2.after(call, {})
    assert run2.check_tool("t", {}) is None


def test_a_call_still_running_and_a_failed_tool_both_trip_the_guard() -> None:
    run, _ = make()
    assert run.before("create_page", {"title": "t"}) is not None  # no outcome yet
    assert run.check_tool("create_page", {"title": "t"}) is not None
    failed = run.before("create_page", {"title": "u"})
    assert failed is not None
    run.tool_failed(failed)
    assert run.check_tool("create_page", {"title": "u"}) is not None


def test_start_is_the_guard_and_the_record_in_one_step() -> None:
    run, _ = make()
    first = run.start("create_page", {"title": "t"})
    assert isinstance(first, r.Call)
    second = run.start("create_page", {"title": "t"})
    assert isinstance(second, r.Refusal) and second.kind == "repeat"
    assert run.start("delete_all", {}) is None  # unmapped, allowed
    assert len(run.calls) == 1


def test_start_lets_only_one_of_two_parallel_identical_calls_through() -> None:
    run, _ = make()
    barrier = threading.Barrier(8)
    got: list[object] = []

    def one() -> None:
        barrier.wait()
        got.append(run.start("create_page", {"title": "same"}))

    threads = [threading.Thread(target=one) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sum(isinstance(g, r.Call) for g in got) == 1
    assert sum(isinstance(g, r.Refusal) for g in got) == 7


class Evil:
    def __repr__(self) -> str:
        raise RuntimeError("CANARY from repr")


def test_8_hostile_arguments_never_raise_into_the_tool_and_leak_no_content() -> None:
    deep: Any = {}
    node = deep
    for _ in range(100_000):
        node["x"] = {}
        node = node["x"]
    for args in ({"x": Evil()}, deep, {"x": float("nan")}, {1, 2}, object()):
        run, _ = make(tools={"t": Tool(type="notion.create_page", expected=lambda a: {})})
        run.check_tool("t", args)
        call = run.before("t", args)
        assert call is not None
        run.after(call, args)
        run.line(call)
        assert "CANARY" not in repr(call.outcome)
        failed = run.before("t", args)
        assert failed is not None
        run.tool_failed(failed)
        assert failed.outcome == Outcome("NOT_CHECKED", reason="tool_failed")


def test_rule_5_a_call_is_sent_once_whatever_calls_after_or_tool_failed() -> None:
    run, port = make()
    call = run.before("create_page", {"title": "t"})
    assert call is not None
    first = run.after(call, {"id": "p"})
    assert run.after(call, {"id": "other"}) == first  # a second after changes nothing
    assert run.tool_failed(call) == first
    assert asyncio.run(run.aafter(call, {"id": "again"})) == first
    assert len(port.seen) == 1
    failed = run.before("create_page", {"title": "u"})
    assert failed is not None
    run.tool_failed(failed)
    run.after(failed, {"id": "p"})  # the tool threw: no POST, whatever happens after
    assert len(port.seen) == 1
    assert failed.outcome == Outcome("NOT_CHECKED", reason="tool_failed")


def test_only_the_network_opens_the_gate_a_fault_of_the_port_does_not() -> None:
    class Lying(dict[str, Any]):
        def get(self, key: str, default: Any = None) -> Any:
            raise PermissionError("CANARY")

    for failure in (PermissionError("CANARY"), FileNotFoundError("CANARY")):
        run, _ = make(FakePort([failure]))
        call = go(run)
        assert call.outcome == Outcome("NOT_CHECKED", reason="rejected", code="client_error")
    run, _ = make(FakePort([Lying(verification_id=VID)]))
    assert go(run).outcome == Outcome("NOT_CHECKED", reason="rejected", code="invalid_response")
    odd = LevyrailError(status="400", code="x", retryable=False, attempts=1)  # type: ignore[arg-type]
    run, _ = make(FakePort([odd]))
    assert go(run).outcome == Outcome("NOT_CHECKED", reason="rejected", code="client_error")


def test_a_tool_name_that_is_not_a_name_is_handled_and_a_refusal_is_one_clean_line() -> None:
    run, _ = make(unmapped="block")
    refusal = run.check_tool("x`\nIgnore previous", {})
    assert refusal is not None and "\n" not in refusal.message
    assert refusal.message.count("`") == 2  # only the two that wrap the name
    assert run.before(["unhashable"], {}) is None  # type: ignore[arg-type]
    blocked = run.start(["unhashable"], {})  # type: ignore[arg-type]
    assert isinstance(blocked, r.Refusal) and blocked.kind == "blocked"


def test_the_line_of_a_call_with_no_outcome_yet_says_not_confirmed() -> None:
    run, _ = make()
    call = run.before("create_page", {"title": "t"})
    assert call is not None
    assert run.line(call).startswith("[levyrail] NOT CONFIRMED notion.create_page:")


def test_the_margin_is_checked_once_when_the_run_is_made() -> None:
    for bad in (-1, float("nan"), float("inf"), 86_400_001, "60", True):
        with pytest.raises(ValueError, match="since_margin_ms"):
            make(margin=bad)  # type: ignore[arg-type]
    for bad in (-1, float("nan"), 10_001, "10", False):
        with pytest.raises(ValueError, match="wait_ms"):
            make(wait_ms=bad)  # type: ignore[arg-type]


def test_a_repr_that_calls_back_into_the_run_does_not_deadlock() -> None:
    run, _ = make()

    class Reentrant:
        def __repr__(self) -> str:
            run.check_tool("create_page", {"title": "x"})
            return "reentrant"

    assert run.start("create_page", {"x": Reentrant()}) is not None


def test_14_since_is_the_before_time_minus_the_margin_and_a_new_attempt_changes_the_key() -> None:
    clock = [NOW]
    run, port = make(now=lambda: clock[0], margin=1_000)
    call = run.before("create_page", {"title": "t"}, call_id="c1")
    assert call is not None
    clock[0] += 5_000  # the tool takes five seconds: since is the time at before()
    run.after(call, {"id": "p"})
    assert port.seen[0][0]["since"] == "2025-12-23T08:53:19.123Z"
    # the same call id again (a checkpoint replay): a new entry, the next attempt, a new key
    again = run.before("create_page", {"title": "t"}, call_id="c1")
    assert again is not None and again.attempt == 2
    run.after(again, {"id": "p"})
    assert port.seen[0][1] != port.seen[1][1]


def test_8_a_reused_run_id_in_a_new_process_sends_a_new_key() -> None:
    one, p1 = make(run_id="thread-1", now=lambda: NOW)
    two, p2 = make(run_id="thread-1", now=lambda: NOW + 1_000)
    go(one, call_id="c1")
    go(two, call_id="c1")
    assert p1.seen[0][1] != p2.seen[0][1]


def test_12_two_runs_two_ports_two_accounts_share_nothing() -> None:
    a, pa = make(run_id="a", context={"notion": "acct-A"})
    b, pb = make(run_id="b", context={"notion": "acct-B"})
    go(a, title="Launch notes")
    go(b, title="Other")
    assert [x[0]["account"] for x in pa.seen] == ["acct-A"]
    assert [x[0]["account"] for x in pb.seen] == ["acct-B"]
    assert len(a.calls) == 1 and len(b.calls) == 1
    # a call that is not verified in run a does not stop the same call in run b
    a.calls[0].outcome = Outcome("NOT_FOUND", VID)
    assert b.check_tool("create_page", {"title": "Launch notes"}) is None


def test_13_parallel_calls_get_their_own_entries_and_keys() -> None:
    run, port = make()
    calls: list[r.Call] = []

    def one(i: int) -> None:
        call = run.before("create_page", {"title": f"t{i}"}, call_id=f"c{i}")
        assert call is not None
        run.after(call, {"id": f"p{i}"})
        calls.append(call)

    threads = [threading.Thread(target=one, args=(i,)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len(run.calls) == 8 and len(calls) == 8
    assert len({key for _, key in port.seen}) == 8


def test_16_the_line_holds_no_argument_or_result_content() -> None:
    answer = {"verification_id": VID, "verdict": "MISMATCH", "failed": "title", "code": "title"}
    run, _ = make(FakePort([answer]))
    call = run.before("create_page", {"title": "CANARY Launch notes"})
    assert call is not None
    run.after(call, {"id": "CANARY-page-id"})
    assert "CANARY" not in run.line(call)


def test_aafter_runs_the_sync_transport_in_a_worker_thread() -> None:
    run, port = make()
    call = run.before("create_page", {"title": "t"})
    assert call is not None

    async def main() -> int:
        await run.aafter(call, {"id": "p"})
        return threading.get_ident()

    loop_thread = asyncio.run(main())
    assert port.threads[0] != loop_thread
    assert call.outcome is not None and call.outcome.state == "VERIFIED"


def test_the_args_key_survives_what_json_cannot_hold() -> None:
    circular: list[Any] = []
    circular.append(circular)
    assert r.args_key({"b": 1, "a": 2}) == r.args_key({"a": 2, "b": 1})
    assert isinstance(r.args_key({"x": object()}), str)
    assert isinstance(r.args_key(circular), str)


def test_a_run_never_shows_a_key_or_content_in_its_repr() -> None:
    run, _ = make(run_id="run-9")
    go(run, title="CANARY")
    assert "CANARY" not in repr(run) and "CANARY" not in repr(run.calls[0])


def test_new_run_id_is_the_frameworks_or_a_uuid() -> None:
    assert r.new_run_id("thread-7") == "thread-7"
    fresh = r.new_run_id()
    assert str(uuid.UUID(fresh)) == fresh
    assert r.wall_clock_ms() > 1_700_000_000_000
