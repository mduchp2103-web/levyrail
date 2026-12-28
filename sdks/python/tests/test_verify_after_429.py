"""ADR-033 §2.3 (28/12/2026): every ``429`` fails the gate in both modes of ``on_no_verdict``,
because an agent's own requests can cause one. An outage (``5xx``, ``408``, no connection) keeps its
meaning. The same cases as ``packages/sdk-ts/test/verify-after-429.test.ts``."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

import pytest

from levyrail.errors import LevyrailError, LevyrailNetworkError
from levyrail.verify_after import GateResult, Run, Tool

VERIFIED = {
    "verification_id": "00000000-0000-4000-8000-000000000001",
    "state": "done",
    "verdict": "VERIFIED",
    "code": None,
    "failed": None,
}


def err(status: int, code: str) -> LevyrailError:
    return LevyrailError(status=status, code=code, retryable=False, attempts=1)


class Port:
    def __init__(self, answers: list[Any]) -> None:
        self.answers = answers
        self.sent = 0

    def create(self, body: Mapping[str, Any], *, idempotency_key: str) -> Mapping[str, Any]:
        self.sent += 1
        step = self.answers.pop(0)
        if isinstance(step, BaseException):
            raise step
        return step  # type: ignore[no-any-return]

    def get(self, verification_id: str) -> Mapping[str, Any]:
        raise AssertionError("no read is due")


def finished(answers: list[Any], mode: str, min_verified: int = 0) -> tuple[Run, Port, GateResult]:
    port = Port(answers)
    run = Run(
        port=port,
        tools={"create_page": Tool(type="notion.create_page", expected=lambda a: {"title": "a"})},
        run_id="run-1",
        context={},
        source="sdk_python",
        unmapped="allow",
        read_only=frozenset(),
        since_margin_ms=60_000,
        wait_ms=10_000,
        now=lambda: 1_766_480_000_123.0,
        on_no_verdict=mode,
        min_verified=min_verified,
    )
    call = run.before("create_page", {"title": "a"})
    assert call is not None
    run.after(call, {})
    return run, port, run.gate()


@pytest.mark.parametrize("mode", ["open", "closed"])
@pytest.mark.parametrize(
    ("code", "reason"),
    [
        ("rate_limited", "rate_limited"),
        ("quota_exceeded", "quota_exceeded"),
        ("a_code_of_a_proxy", "rate_limited"),
    ],
)
def test_every_429_fails_in_both_modes(mode: str, code: str, reason: str) -> None:
    _, _, result = finished([err(429, code)], mode)
    assert (result.passed, result.not_checked, result.calls[0].reason) == (False, (), reason)


@pytest.mark.parametrize(
    "failure",
    [
        err(500, "internal"),
        err(503, "service_unavailable"),
        err(408, "request_timeout"),
        LevyrailNetworkError(timed_out=False, outcome_unknown=True, attempts=3),
    ],
)
def test_an_outage_passes_open_and_fails_closed(failure: BaseException) -> None:
    _, _, result = finished([failure], "open")
    assert result.passed and result.not_checked == ("create_page",)
    assert not finished([failure], "closed")[2].passed


def test_too_many_requests_are_checked_again_and_a_spent_quota_is_not() -> None:
    run, port, first = finished([err(429, "rate_limited"), VERIFIED], "open", 1)
    assert not first.passed and run.gate().passed and port.sent == 2
    run, port, first = finished([err(429, "quota_exceeded"), VERIFIED], "open", 1)
    assert not first.passed and not run.gate().passed and port.sent == 1


def test_the_last_answer_decides_and_a_stored_verdict_stays() -> None:
    limit, down = err(429, "rate_limited"), err(503, "service_unavailable")
    missing = {**VERIFIED, "verdict": "NOT_FOUND", "code": "page_not_found"}

    def last(first: Any, second: Any) -> tuple[str, int]:
        # ``min_verified`` 1 keeps the run going, so the call is asked again after an outage too
        run, _, _ = finished([first, second], "open", 1)
        result = run.gate()
        return result.calls[0].reason or result.calls[0].state, len(result.not_checked)

    assert last(limit, down) == ("levyrail_unavailable", 1)
    assert last(down, limit) == ("rate_limited", 0)
    assert last(missing, limit) == ("NOT_FOUND", 0)
