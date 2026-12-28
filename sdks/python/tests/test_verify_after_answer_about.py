"""The gate counts a verdict only when the answer can be about the write it was asked for
(R6PY-2, Fable audit round 6): a field the answer carries must match the mapped type and the call id
that were sent, a verdict comes only from a finished record, and one verification cannot confirm
two writes. A minimal answer without those fields is still read as before."""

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


def test_one_verification_given_to_two_writes_confirms_only_one() -> None:
    run = run_of(Port([answer("VERIFIED", V1), answer("VERIFIED", V1)]))
    call(run)
    call(run, "send_mail", "a@b.c")
    result = run.gate()
    assert not result.passed and result.verified == 1 and result.verification_ids == (V1,)


def test_two_writes_with_two_verifications_still_pass() -> None:
    run = run_of(Port([answer("VERIFIED", V1), answer("VERIFIED", V2)]))
    call(run)
    call(run, "send_mail", "a@b.c")
    result = run.gate()
    assert result.passed and result.verified == 2
