"""The gate counts a verdict only when the answer can be about the write it was asked for
(R6PY-2, Fable audit round 6): a field the answer carries must match the mapped type and the call id
that were sent, and a verdict comes only from a finished record, so an answer replayed for another
call is refused by its call id. A minimal answer without those fields is still read as before."""

from __future__ import annotations

from typing import Any

import pytest

from levyrail.verify_after._run import outcome_of
from test_verify_after_gate import TOOLS, V1, V2, Port, answer, call, run_of

TYPE = TOOLS["create_page"].type


def _gate_of(reply: dict[str, Any]) -> Any:
    run = run_of(Port([reply]))
    call(run)
    return run.gate()


@pytest.mark.parametrize(
    "extra",
    [
        {"state": "reading"},
        {"type": "stripe.refund"},
        {"external": {"source": "sdk_python", "action_id": "another-call"}},
        {"external": "not an object"},
    ],
    ids=["unfinished", "other type", "other call", "external not an object"],
)
def test_a_verified_answer_about_something_else_does_not_open_the_gate(
    extra: dict[str, Any],
) -> None:
    result = _gate_of({**answer("VERIFIED", V1), **extra})
    assert not result.passed and result.verified == 0


def test_the_same_answer_with_its_own_type_and_call_id_passes() -> None:
    run = run_of(Port([]))
    c = run.before("create_page", {"title": "Launch notes"})
    assert c is not None
    reply = {
        **answer("VERIFIED", V1),
        "type": TYPE,
        "external": {"source": "sdk_python", "action_id": c.call_id},
    }
    assert outcome_of(reply, expected_type=TYPE, call_id=c.call_id).state == "VERIFIED"
    assert outcome_of(reply, expected_type="gmail.send", call_id=c.call_id).state == "NOT_CHECKED"
    assert outcome_of(reply, expected_type=TYPE, call_id="x").state == "NOT_CHECKED"


def test_one_answer_replayed_for_a_second_write_is_refused_by_its_call_id() -> None:
    # The API echoes the call id it was given as ``external.action_id``: the answer of the first
    # write is not the answer of the second (R6PY-2, the replayed answer).
    run = run_of(Port([]))
    first = run.before("create_page", {"title": "Launch notes"})
    assert first is not None
    own = {
        **answer("VERIFIED", V1),
        "type": TYPE,
        "external": {"source": "sdk_python", "action_id": first.call_id},
    }
    second = run.before("create_page", {"title": "Other page"})
    assert second is not None
    assert outcome_of(own, expected_type=TYPE, call_id=first.call_id).state == "VERIFIED"
    assert outcome_of(own, expected_type=TYPE, call_id=second.call_id).state == "NOT_CHECKED"


def test_two_writes_with_two_verifications_still_pass() -> None:
    run = run_of(Port([answer("VERIFIED", V1), answer("VERIFIED", V2)]))
    call(run)
    call(run, "send_mail", "a@b.c")
    result = run.gate()
    assert result.passed and result.verified == 2


def test_a_read_that_answers_for_another_type_or_call_leaves_the_call_reading() -> None:
    # the later GET is held to the same type and call id as the first answer (R6PY-2)
    for extra in ({"type": "stripe.refund"}, {"external": {"action_id": "another-call"}}):
        reading = {"verification_id": V1, "state": "reading", "verdict": None}
        port = Port([reading], [{**answer("VERIFIED", V1), **extra}])
        run = run_of(port)
        call(run)
        result = run.gate()
        assert not result.passed and result.verified == 0 and port.got == [V1]


@pytest.mark.parametrize(
    "extra",
    [
        {"type": "stripe.refund"},
        {"external": {"source": "sdk_python", "action_id": "another-call"}},
    ],
    ids=["other type", "other call"],
)
def test_a_reading_answer_about_another_write_is_not_a_reading_either(
    extra: dict[str, Any],
) -> None:
    reading = {"verification_id": V1, "state": "reading", "verdict": None, **extra}
    got = outcome_of(reading, expected_type=TYPE, call_id="call-1")
    assert (got.state, got.code) == ("NOT_CHECKED", "invalid_response")
    mine = {"verification_id": V1, "state": "reading", "verdict": None}
    assert outcome_of(mine, expected_type=TYPE, call_id="call-1").state == "READING"
