"""ADR-033 §2.4, the completion gate: tests 2, 3, 5, 6, 7, 8 (never passes), 11 and 17.

A recorded fake of the two verification routes answers from a script and keeps what it saw.
"""

from __future__ import annotations

import asyncio
import copy
import re
import threading
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

import pytest

from levyrail.errors import LevyrailError, LevyrailNetworkError
from levyrail.verify_after import Call, LevyrailGateError, Run, Tool

NOW = 1_766_480_000_123.0
V1 = "00000000-0000-4000-8000-000000000001"
V2 = "00000000-0000-4000-8000-000000000002"
V3 = "00000000-0000-4000-8000-000000000003"


def answer(
    verdict: str, vid: str, code: str | None = None, failed: str | None = None
) -> dict[str, Any]:
    return {
        "verification_id": vid,
        "state": "done",
        "verdict": verdict,
        "code": code,
        "failed": failed,
    }


READING = {"verification_id": V1, "state": "reading", "verdict": None}


@dataclass
class Port:
    posts: list[Any] = field(default_factory=list)
    gets: list[Any] = field(default_factory=list)
    seen: list[tuple[dict[str, Any], str]] = field(default_factory=list)
    got: list[str] = field(default_factory=list)
    overrun: int = 0  # a call past the end of the script (an extra POST or GET)

    def create(self, body: Mapping[str, Any], *, idempotency_key: str) -> Mapping[str, Any]:
        self.seen.append((copy.deepcopy(dict(body)), idempotency_key))
        if not self.posts:
            self.overrun += 1
            raise IndexError("the script has no answer left")
        step = self.posts.pop(0)
        if isinstance(step, BaseException):
            raise step
        return step  # type: ignore[no-any-return]

    def get(self, verification_id: str) -> Mapping[str, Any]:
        self.got.append(verification_id)
        if not self.gets:
            self.overrun += 1
            raise IndexError("the script has no answer left")
        step = self.gets.pop(0)
        if isinstance(step, BaseException):
            raise step
        return step  # type: ignore[no-any-return]


TOOLS = {
    "create_page": Tool(type="notion.create_page", expected=lambda a: {"title": a["title"]}),
    "send_mail": Tool(type="gmail.send", expected=lambda a: {"to": a["to"]}),
}


def run_of(port: Port, **kw: Any) -> Run:
    return Run(
        port=port,
        tools=TOOLS,
        run_id="run-1",
        context={},
        source="sdk_python",
        unmapped="allow",
        read_only=frozenset(),
        since_margin_ms=60_000,
        wait_ms=10_000,
        now=lambda: NOW,
        **kw,
    )


def call(run: Run, tool: str = "create_page", arg: str = "Launch notes") -> Call:
    args = {"title": arg} if tool == "create_page" else {"to": arg}
    c = run.before(tool, args)
    assert c is not None
    run.after(c, {})
    return c


def test_1_a_run_with_every_call_verified_passes_and_lists_the_ids() -> None:
    port = Port([answer("VERIFIED", V1), answer("VERIFIED", V2)])
    run = run_of(port)
    call(run)
    call(run, "send_mail", "a@b.c")
    result = run.gate()
    assert result.passed and not result.must_continue and not result.exhausted
    assert result.verification_ids == (V1, V2) and result.verified == 2
    assert result.messages == () and run.gate_result is result


@pytest.mark.parametrize("verdict", ["MISMATCH", "NOT_FOUND", "PENDING", "UNVERIFIABLE"])
def test_2_a_verdict_that_is_not_verified_does_not_pass_and_ends_with_the_error(
    verdict: str,
) -> None:
    # three posts: the first call, then one more attempt per round (two rounds)
    port = Port([answer(verdict, V1, "title", "title")] * 3)
    run = run_of(port, max_gate_rounds=2)
    call(run)
    first = run.gate()
    second = run.gate()
    last = run.gate()
    assert [r.must_continue for r in (first, second, last)] == [True, True, False]
    assert first.passed is False and "create_page" in first.message
    assert last.exhausted
    with pytest.raises(LevyrailGateError) as e:
        last.raise_if_exhausted()
    assert e.value.result is last and "create_page" in str(e.value)
    assert "Launch notes" not in str(e.value) and "Launch notes" not in last.message
    assert len(port.seen) == 3 and not port.overrun
    assert len({key for _, key in port.seen}) == 3


def test_3_a_fixed_mismatch_passes_on_the_next_round_with_a_new_key() -> None:
    port = Port([answer("MISMATCH", V1, "title", "title"), answer("VERIFIED", V2)])
    run = run_of(port)
    call(run)
    first = run.gate()
    assert first.must_continue and first.messages[0].startswith("`create_page` wrote something")
    second = run.gate()  # the model corrected the object with an update tool
    assert second.passed and second.verification_ids == (V2,)
    (b1, k1), (b2, k2) = port.seen
    assert k1 != k2 and b1["since"] == b2["since"] and b1["expected"] == b2["expected"]
    assert re.fullmatch(r"lr-va-[0-9a-f]{64}", k2)


def test_the_earlier_attempt_stays_on_the_handle_and_the_latest_decides() -> None:
    port = Port([answer("NOT_FOUND", V1, "page_not_found"), answer("VERIFIED", V2)])
    run = run_of(port)
    c = call(run)
    run.gate()
    run.gate()
    assert [o.state for o in c.history] == ["NOT_FOUND"]
    assert c.outcome is not None and c.outcome.state == "VERIFIED"
    assert c.attempt == 2


def test_after_same_second_the_next_attempt_goes_one_more_second_back() -> None:
    port = Port([answer("UNVERIFIABLE", V1, "same_second_as_token"), answer("VERIFIED", V2)])
    run = run_of(port)
    call(run)
    run.gate()
    run.gate()
    assert port.seen[0][0]["since"] == "2025-12-23T08:52:20.123Z"
    assert port.seen[1][0]["since"] == "2025-12-23T08:52:19.123Z"


def test_4_nothing_is_verified_again_that_has_nothing_new_to_read() -> None:
    boom = LevyrailError(status=422, code="invalid_since", retryable=False, attempts=1)
    quota = LevyrailError(status=429, code="quota_exceeded", retryable=False, attempts=1)
    denied = LevyrailError(status=403, code="forbidden_scope", retryable=False, attempts=1)
    port = Port([boom, quota, denied])
    run = run_of(port)
    call(run)
    call(run, "send_mail", "a@b.c")
    call(run, arg="Other")
    run.gate()
    run.gate()
    assert len(port.seen) == 3  # no second POST for a rejection, a spent quota or a refused key


def test_5_report_ends_the_run_with_the_result_on_the_handle_and_off_skips_the_gate() -> None:
    port = Port([answer("NOT_FOUND", V1, "page_not_found")])
    report = run_of(port, gate="report")
    call(report)
    result = report.gate()
    assert not result.passed and not result.must_continue and not result.exhausted
    assert report.gate_result is result
    result.raise_if_exhausted()  # report never raises
    off_port = Port([READING], [answer("VERIFIED", V1)])
    off = run_of(off_port, gate="off")
    call(off)
    assert off.gate().passed and off_port.got == [] and len(off_port.seen) == 1


def test_6_a_202_is_read_again_by_the_gate_with_one_get() -> None:
    port = Port([READING], [answer("VERIFIED", V1)])
    run = run_of(port)
    call(run)
    result = run.gate()
    assert result.passed and port.got == [V1] and len(port.seen) == 1


def test_6_a_read_that_has_not_ended_or_fails_leaves_the_call_unconfirmed() -> None:
    for step in (
        READING,
        RuntimeError("x"),
        LevyrailNetworkError(timed_out=True, outcome_unknown=False, attempts=1),
    ):
        run = run_of(Port([READING], [step]))
        call(run)
        result = run.gate()
        assert not result.passed and result.calls[0].state == "READING"
        assert "not confirmed" in result.message


def test_7_levyrail_unavailable_fails_closed_and_passes_open_with_not_checked_listed() -> None:
    down = LevyrailNetworkError(timed_out=False, outcome_unknown=True, attempts=3)
    closed = run_of(Port([down]), on_no_verdict="closed", min_verified=0)
    call(closed)
    assert not closed.gate().passed
    op = run_of(Port([down]), on_no_verdict="open", min_verified=0)
    call(op)
    result = op.gate()
    assert result.passed and result.not_checked == ("create_page",) and result.verified == 0


def test_7_open_never_lets_a_spent_quota_through() -> None:
    quota = LevyrailError(status=429, code="quota_exceeded", retryable=False, attempts=1)
    run = run_of(Port([quota]), on_no_verdict="open", min_verified=0)
    call(run)
    assert not run.gate().passed


def test_7_open_an_outage_whose_next_attempt_finds_the_quota_spent_no_longer_passes() -> None:
    down = LevyrailNetworkError(timed_out=False, outcome_unknown=True, attempts=3)
    quota = LevyrailError(status=429, code="quota_exceeded", retryable=False, attempts=1)
    missing, found = answer("NOT_FOUND", V1, "page_not_found"), answer("VERIFIED", V2)
    run = run_of(Port([down, missing, quota, found]), on_no_verdict="open")
    call(run)
    call(run, "send_mail", "a@b.c")
    assert not run.gate().passed  # the mail was not found yet
    result = run.gate()
    assert not result.passed and result.verified == 1 and result.not_checked == ()
    assert result.calls[0].reason == "quota_exceeded"


@pytest.mark.parametrize(
    "failure",
    [
        LevyrailError(status=422, code="invalid_since", retryable=False, attempts=1),
        LevyrailError(status=403, code="forbidden_scope", retryable=False, attempts=1),
        LevyrailError(status=404, code="not_found", retryable=False, attempts=1),
        RuntimeError("a bug"),
    ],
)
def test_8_a_rejected_call_never_passes_not_even_open(failure: BaseException) -> None:
    run = run_of(Port([failure]), on_no_verdict="open", min_verified=0)
    call(run)
    assert not run.gate().passed


def test_8_a_tool_that_failed_or_a_map_that_threw_never_passes_open() -> None:
    run = run_of(Port([]), on_no_verdict="open", min_verified=0)
    c = run.before("create_page", {"title": "t"})
    d = run.before("send_mail", {})  # the map reads args["to"]: it throws
    assert c is not None and d is not None
    run.tool_failed(c)
    run.after(d, {})
    result = run.gate()
    assert not result.passed and len(result.messages) == 2


def test_11_min_verified_one_needs_a_verified_write_and_zero_does_not() -> None:
    empty = run_of(Port([]), min_verified=1)
    result = empty.gate()
    assert not result.passed and result.verified == 0 and "needs 1 verified" in result.message
    assert run_of(Port([]), min_verified=0).gate().passed


def test_a_run_with_one_verified_and_one_not_does_not_pass() -> None:
    run = run_of(Port([answer("VERIFIED", V1), answer("NOT_FOUND", V2, "page_not_found")]))
    call(run)
    call(run, "send_mail", "a@b.c")
    result = run.gate()
    assert not result.passed and result.verified == 1
    assert [c.state for c in result.calls] == ["VERIFIED", "NOT_FOUND"]
    assert result.messages == (
        "`send_mail`: the outcome is not confirmed. "
        "Do not call `send_mail` again for this. Report it as not confirmed.",
    )


def test_17_with_streamed_output_required_ends_with_the_error_at_once() -> None:
    run = run_of(Port([answer("NOT_FOUND", V1, "page_not_found")]))
    call(run)
    with pytest.raises(LevyrailGateError):
        run.finish()
    ok = run_of(Port([answer("VERIFIED", V1)]))
    call(ok)
    assert ok.finish().passed
    rep = run_of(Port([answer("NOT_FOUND", V1)]), gate="report")
    call(rep)
    assert not rep.finish().passed  # report: the result is only returned


def test_a_call_still_running_at_the_gate_is_not_confirmed() -> None:
    run = run_of(Port([]))
    run.before("create_page", {"title": "t"})
    result = run.gate()
    assert not result.passed and result.calls[0].state == "READING"


def test_two_runs_have_their_own_gate() -> None:
    a = run_of(Port([answer("VERIFIED", V1)]))
    b = run_of(Port([answer("NOT_FOUND", V2)]))
    call(a)
    call(b)
    assert a.gate().passed and not b.gate().passed


def test_agate_runs_in_a_worker_thread() -> None:
    threads: list[int] = []

    class Spy(Port):
        def get(self, verification_id: str) -> Mapping[str, Any]:
            threads.append(threading.get_ident())
            return super().get(verification_id)

    run = run_of(Spy([READING], [answer("VERIFIED", V1)]))
    call(run)
    assert asyncio.run(run.agate()).passed
    assert threads and threads[0] != threading.get_ident()


def test_the_error_names_no_content() -> None:
    run = run_of(Port([answer("NOT_FOUND", V1, "CANARY title")]))
    call(run, arg="CANARY")
    result = run.gate(can_continue=False)
    assert "CANARY" not in repr(result) and "CANARY" not in str(LevyrailGateError(result))
    assert not result.passed and result.exhausted


# --- the gate's review: a failed re-attempt never erases a stored verdict (rule 6) ---

DOWN = LevyrailNetworkError(timed_out=False, outcome_unknown=True, attempts=3)
SPENT = LevyrailError(status=429, code="quota_exceeded", retryable=False, attempts=1)


@pytest.mark.parametrize("verdict", ["NOT_FOUND", "MISMATCH", "PENDING", "UNVERIFIABLE"])
@pytest.mark.parametrize("failure", [DOWN, SPENT], ids=["unavailable", "quota"])
def test_a_failed_reattempt_does_not_turn_a_stored_verdict_into_a_pass_when_open(
    verdict: str, failure: BaseException
) -> None:
    port = Port([answer("VERIFIED", V1), answer(verdict, V2, "title", "title"), failure])
    run = run_of(port, on_no_verdict="open", min_verified=1)
    call(run)
    call(run, "send_mail", "a@b.c")
    assert not run.gate().passed  # round 1: the verdict stands
    second = run.gate()  # round 2: the extra attempt could not be sent
    assert not second.passed and second.calls[1].state == verdict
    assert second.not_checked == () and len(port.seen) == 3 and not port.overrun


def test_a_failed_reattempt_is_kept_in_the_history_and_the_verdict_decides() -> None:
    port = Port([answer("NOT_FOUND", V1, "page_not_found"), DOWN])
    run = run_of(port, on_no_verdict="open", min_verified=0)
    c = call(run)
    run.gate()
    run.gate()
    assert c.outcome is not None and c.outcome.state == "NOT_FOUND"
    assert [o.state for o in c.history] == ["NOT_FOUND", "NOT_CHECKED"]  # the failed try is kept


def test_a_call_that_never_had_a_verdict_still_passes_open_after_a_failed_reattempt() -> None:
    run = run_of(Port([DOWN, DOWN]), on_no_verdict="open", min_verified=0)
    call(run)
    run.gate()
    assert run.gate().passed


# --- the gate counts evidence once ---


def test_the_same_write_twice_counts_once_toward_min_verified() -> None:
    port = Port([answer("VERIFIED", V1), answer("VERIFIED", V2)])
    run = run_of(port, min_verified=2)
    args = {"title": "Launch notes"}
    for _ in range(2):
        c = run.before("create_page", args, call_id="c1")
        assert c is not None
        run.after(c, {})
    result = run.gate()
    assert result.verified == 1 and not result.passed


def test_two_calls_with_one_verification_id_count_once() -> None:
    port = Port([answer("VERIFIED", V1), answer("VERIFIED", V1)])
    run = run_of(port, min_verified=2)
    call(run)
    call(run, "send_mail", "a@b.c")
    result = run.gate()
    assert result.verification_ids == (V1,) and not result.passed


def test_two_different_writes_with_a_reused_call_id_both_count() -> None:
    port = Port([answer("VERIFIED", V1), answer("VERIFIED", V2)])
    run = run_of(port, min_verified=2)
    for title in ("One", "Two"):
        c = run.before("create_page", {"title": title}, call_id="call_0")
        assert c is not None
        run.after(c, {})
    assert run.gate().passed


# --- the gate reads the verification it asked for ---


def test_a_read_that_answers_for_another_verification_is_not_taken() -> None:
    run = run_of(Port([READING], [answer("VERIFIED", V3)]))
    call(run)
    result = run.gate()
    assert not result.passed and result.calls[0].state == "READING"


# --- behaviour the first tests left unpinned ---


def test_a_retry_after_levyrail_unavailable_can_pass_the_next_round() -> None:
    port = Port([DOWN, answer("VERIFIED", V2)])
    run = run_of(port)
    call(run)
    assert not run.gate().passed
    second = run.gate()
    assert second.passed and second.round == 2 and len(port.seen) == 2


def test_open_with_nothing_verified_still_fails_when_a_verified_write_is_needed() -> None:
    run = run_of(Port([DOWN]), on_no_verdict="open", min_verified=1)
    call(run)
    result = run.gate()
    assert not result.passed and "needs 1 verified" in result.message


def test_open_does_not_let_a_call_that_is_still_reading_through() -> None:
    run = run_of(Port([READING], [READING]), on_no_verdict="open", min_verified=0)
    call(run)
    assert not run.gate().passed


@pytest.mark.parametrize(
    ("rounds", "expected"), [(0, [False]), (1, [True, False]), (3, [True] * 3)]
)
def test_max_gate_rounds_sets_how_many_times_the_run_continues(
    rounds: int, expected: list[bool]
) -> None:
    port = Port([answer("NOT_FOUND", V1, "page_not_found")] * 5)
    run = run_of(port, max_gate_rounds=rounds)
    call(run)
    got = [run.gate().must_continue for _ in expected]
    assert got == expected
    assert run.gate_result is not None and run.gate_result.exhausted == (not expected[-1])


def test_report_evaluates_each_time_but_never_sends_an_extra_attempt() -> None:
    port = Port([answer("MISMATCH", V1, "title", "title")])
    run = run_of(port, gate="report")
    call(run)
    first, second = run.gate(), run.gate()
    assert (first.round, second.round) == (1, 2) and not second.passed
    assert len(port.seen) == 1 and not port.overrun  # no round was spent: nothing continues


def test_the_options_of_the_gate_are_checked_by_the_run() -> None:
    with pytest.raises(ValueError, match="gate"):
        run_of(Port(), gate="Required")
    with pytest.raises(ValueError, match="on_no_verdict"):
        run_of(Port(), on_no_verdict="Open")


def test_the_reattempt_checks_the_same_body_even_if_the_args_are_changed_in_between() -> None:
    port = Port([answer("MISMATCH", V1, "title", "title"), answer("VERIFIED", V2)])
    tools = {"nest": Tool(type="notion.create_page", expected=lambda a: {"p": a["p"]})}
    run = Run(
        port=port, tools=tools, run_id="run-1", context={}, source="sdk_python", unmapped="allow",
        read_only=frozenset(), since_margin_ms=60_000, wait_ms=10_000, now=lambda: NOW,
    )  # fmt: skip
    args: dict[str, Any] = {"p": {"k": 1}}
    c = run.before("nest", args)
    assert c is not None
    run.after(c, {})
    run.gate()
    args["p"].clear()  # the framework reuses and empties its dict
    run.gate()
    assert [b["expected"] for b, _ in port.seen] == [{"p": {"k": 1}}, {"p": {"k": 1}}]


# --- the delta review: a new answer decides; a stored verdict is not repeated or re-sent ---


@pytest.mark.parametrize("new", ["MISMATCH", "READING"])
def test_a_new_answer_to_the_extra_attempt_decides_not_the_old_verdict(new: str) -> None:
    second = answer("MISMATCH", V2, "title", "title") if new == "MISMATCH" else READING
    run = run_of(Port([answer("NOT_FOUND", V1, "page_not_found"), second], [READING]))
    c = call(run)
    run.gate()
    result = run.gate()
    assert c.outcome is not None and c.outcome.state == new
    assert result.calls[0].state == new and not result.passed


def test_a_stored_verdict_is_in_the_history_once_however_many_attempts_fail() -> None:
    port = Port([answer("NOT_FOUND", V1, "page_not_found"), DOWN, DOWN, DOWN])
    run = run_of(port, max_gate_rounds=4, on_no_verdict="open", min_verified=0)
    c = call(run)
    for _ in range(4):
        run.gate()
    states = [o.state for o in c.history]
    assert states.count("NOT_FOUND") == 1 and len(port.seen) == 4 and not port.overrun


def test_a_call_refused_for_good_is_not_sent_again_in_the_next_rounds() -> None:
    port = Port([answer("NOT_FOUND", V1, "page_not_found"), SPENT, SPENT, SPENT])
    run = run_of(port, max_gate_rounds=4)
    c = call(run)
    for _ in range(4):
        run.gate()
    assert c.outcome is not None and c.outcome.state == "NOT_FOUND"
    assert len(port.seen) == 2  # the first call and one extra attempt, which was refused


def test_since_does_not_drift_back_when_the_extra_attempt_got_no_answer() -> None:
    port = Port([answer("UNVERIFIABLE", V1, "same_second_as_token"), DOWN, DOWN])
    run = run_of(port, max_gate_rounds=3)
    c = call(run)
    for _ in range(3):
        run.gate()
    sinces = [b["since"] for b, _ in port.seen]
    assert len(set(sinces[1:])) == 1 and sinces[1] != sinces[0]  # one step back, then still
    assert c.since == sinces[1]
