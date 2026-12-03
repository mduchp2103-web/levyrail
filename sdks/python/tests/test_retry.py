"""What the shared vectors cannot say (NaN, a bool, the default jitter) and the errors
(packages/sdk-ts/test/retry.test.ts and errors.test.ts)."""

from __future__ import annotations

import math
from typing import Any

import pytest

from levyrail import (
    Failure,
    FieldError,
    HttpFailure,
    LevyrailError,
    LevyrailNetworkError,
    NetworkFailure,
    ProblemFailure,
    RetryAfter,
    RetryDecision,
    decide_retry,
    parse_retry_after,
)

INVALID = RetryDecision(False, reason="invalid_input")


NET = NetworkFailure()


def decide(failure: Failure = NET, **over: Any) -> RetryDecision:
    args: dict[str, Any] = {"method": "GET", "has_idempotency_key": False, "retries_done": 0}
    args |= {"max_retries": 2, "max_wait_ms": 10_000, "random": lambda: 0.5}
    return decide_retry(**(args | over), failure=failure)


@pytest.mark.parametrize("bad", [math.nan, math.inf, True, "2", None])
def test_numbers_that_are_not_valid_never_send_a_request_again(bad: Any) -> None:
    assert decide(max_retries=bad, retries_done=99) == INVALID
    assert decide(retries_done=bad) == INVALID
    assert decide(max_wait_ms=bad) == INVALID
    assert decide(ProblemFailure(True, 3), max_wait_ms=bad) == INVALID
    assert decide(max_retries=2.0, retries_done=1.0) == RetryDecision(True, 375)  # as JavaScript


@pytest.mark.parametrize("bad", [-5, math.nan, math.inf])
def test_a_retry_after_that_is_not_a_number_of_0_or_more_is_not_no_wait(bad: float) -> None:
    unreadable = RetryDecision(False, reason="retry_after_unreadable")
    assert decide(ProblemFailure(True, bad)) == unreadable
    assert decide(HttpFailure(503, bad)) == unreadable


def test_the_wait_is_never_shorter_than_asked_and_the_jitter_stays_in_range() -> None:
    assert decide(ProblemFailure(True, 0.0015)) == RetryDecision(True, 2)  # never rounded down
    assert decide(random=lambda: math.nan).wait_ms == 188
    for _ in range(50):
        d = decide_retry(
            method="GET",
            has_idempotency_key=False,
            retries_done=0,
            max_retries=2,
            max_wait_ms=10_000,
            failure=NetworkFailure(),
        )
        assert d.wait_ms is not None and 125 <= d.wait_ms <= 250


def test_a_date_against_a_clock_that_is_not_finite_is_unreadable() -> None:
    for now in (math.nan, math.inf):
        date = "Sun, 06 Nov 1994 08:49:37 GMT"
        assert parse_retry_after(date, now) == RetryAfter(unreadable=True)
    assert parse_retry_after("3", math.nan) == RetryAfter(seconds=3)


def test_an_error_carries_what_the_problem_said_as_fields_not_in_the_message() -> None:
    e = LevyrailError(
        status=409,
        code="approval_invalidated",
        retryable=False,
        title="t",
        detail="d with a secret-looking lr_test_x",
        remediation="r",
        errors=(FieldError("/a", "m"),),
        retry_after_seconds=3,
        attempts=2,
        outcome_unknown=True,
        idempotency_key="k-1",
    )
    assert str(e) == "approval_invalidated (409)"
    assert "lr_test_x" not in repr(e)
    assert (e.title, e.detail, e.remediation, e.retry_after_seconds, e.attempts) == (
        "t",
        "d with a secret-looking lr_test_x",
        "r",
        3,
        2,
    )
    assert (e.outcome_unknown, e.idempotency_key) == (True, "k-1")
    assert e.errors == (FieldError("/a", "m"),)
    bare = LevyrailError(status=500, code="unknown", retryable=False, attempts=1)
    assert bare.outcome_unknown is False
    assert [bare.title, bare.detail, bare.remediation, bare.errors] == [None] * 4
    assert bare.retry_after_seconds is None and bare.idempotency_key is None


def test_a_network_error_says_a_timeout_and_hands_the_key_back() -> None:
    a = LevyrailNetworkError(timed_out=True, outcome_unknown=True, attempts=3, idempotency_key="k")
    assert (str(a), a.timed_out, a.outcome_unknown, a.attempts, a.idempotency_key) == (
        "the request timed out",
        True,
        True,
        3,
        "k",
    )
    b = LevyrailNetworkError(timed_out=False, outcome_unknown=False, attempts=1)
    assert str(b) == "the request could not be sent"
    assert b.idempotency_key is None


def test_an_integer_too_large_for_a_float_is_invalid_input_not_an_overflow() -> None:
    huge = 10**400
    assert decide(max_retries=huge) == INVALID
    assert decide(retries_done=huge) == INVALID
    assert decide(max_wait_ms=huge) == INVALID
    assert decide(ProblemFailure(True, huge)) == RetryDecision(
        False, reason="retry_after_unreadable"
    )


# --- independent review of py-1 (each test was red before its fix) ---


def test_a_huge_retry_count_gives_the_capped_wait_not_an_overflow() -> None:
    # TS: 2 ** 1100 is Infinity, min(max_wait, Infinity) is max_wait. An exact int power raised.
    d = decide_retry(
        method="GET",
        has_idempotency_key=False,
        retries_done=1100,
        max_retries=2000,
        max_wait_ms=10_000,
        failure=NET,
        random=lambda: 0.5,
    )
    assert d == RetryDecision(True, wait_ms=10_000)


def test_a_huge_clock_is_no_clock_not_an_overflow() -> None:
    date = "Tue, 01 Dec 2026 10:00:03 GMT"
    assert parse_retry_after(date, 10**400) == RetryAfter(unreadable=True)


def test_errors_survive_pickle_and_copy_with_every_field() -> None:
    import copy
    import pickle

    e = LevyrailError(
        status=409,
        code="approval_invalidated",
        retryable=False,
        title="t",
        detail="d",
        remediation="r",
        errors=(FieldError("/a", "m"),),
        retry_after_seconds=3,
        attempts=2,
        outcome_unknown=True,
        idempotency_key="k-1",
    )
    n = LevyrailNetworkError(
        timed_out=True, outcome_unknown=True, attempts=3, idempotency_key="k-2"
    )
    for original in (e, n):
        for clone in (pickle.loads(pickle.dumps(original)), copy.copy(original)):  # noqa: S301 (our own bytes)
            assert type(clone) is type(original)
            assert clone.__dict__ == original.__dict__
            assert clone.args == original.args


def test_the_message_never_carries_detail() -> None:
    e = LevyrailError(
        status=409,
        code="approval_invalidated",
        retryable=False,
        detail="secret lr_test_x",
        attempts=1,
    )
    assert repr(e) == "LevyrailError('approval_invalidated (409)')"
    assert e.args == ("approval_invalidated (409)",)


def test_a_wait_is_compared_to_the_cap_after_rounding_up() -> None:
    # 1.0995 s is 1099.5 ms, which is sent as 1100 ms: above a cap of 1099.5 ms.
    d = decide_retry(
        method="GET",
        has_idempotency_key=False,
        retries_done=0,
        max_retries=3,
        max_wait_ms=1099.5,
        failure=ProblemFailure(True, 1.0995),
    )
    assert d == RetryDecision(False, reason="retry_after_too_long")


@pytest.mark.parametrize("bad", [None, "0.9"])
def test_a_random_source_that_is_not_a_float_counts_as_a_half(bad: Any) -> None:
    kwargs: dict[str, Any] = dict(
        method="GET", has_idempotency_key=False, retries_done=1, max_retries=3, max_wait_ms=10_000
    )
    half = decide_retry(**kwargs, failure=NET, random=lambda: 0.5)
    assert decide_retry(**kwargs, failure=NET, random=lambda: bad) == half


def test_a_retry_after_so_large_that_the_product_overflows_is_too_long() -> None:
    # 1e306 * 1000 is infinity: TS answers retry_after_too_long; ceil(inf) raised OverflowError.
    d = decide_retry(
        method="GET",
        has_idempotency_key=False,
        retries_done=0,
        max_retries=3,
        max_wait_ms=1000,
        failure=ProblemFailure(True, 1e306),
    )
    assert d == RetryDecision(False, reason="retry_after_too_long")
