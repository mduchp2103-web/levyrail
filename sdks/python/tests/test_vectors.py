"""The retry rule as data (tests/contract/vectors/retry.json and retry-after.json): the same cases
the TypeScript SDK passes (packages/sdk-ts/test/vectors.test.ts), so the two cannot drift apart on
when a request is sent again."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from levyrail import (
    Failure,
    HttpFailure,
    NetworkFailure,
    ProblemFailure,
    decide_retry,
    parse_retry_after,
)

VECTORS = Path(__file__).resolve().parents[3] / "tests" / "contract" / "vectors"
CASES: list[dict[str, Any]] = json.loads((VECTORS / "retry.json").read_text("utf-8"))["cases"]
AFTER: list[dict[str, Any]] = json.loads((VECTORS / "retry-after.json").read_text("utf-8"))["cases"]


def failure_of(raw: dict[str, Any]) -> Failure:
    if raw["kind"] == "network":
        return NetworkFailure()
    seconds = raw.get("retry_after_seconds")
    unreadable = raw.get("retry_after_unreadable") is True
    if raw["kind"] == "problem":
        return ProblemFailure(raw["retryable"], seconds, unreadable)
    return HttpFailure(raw["status"], seconds, unreadable)


def test_the_retry_vectors_are_a_conformance_suite() -> None:
    assert len(CASES) >= 60
    assert len({c["name"] for c in CASES}) == len(CASES)


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_a_retry_vector(case: dict[str, Any]) -> None:
    i = case["input"]
    decision = decide_retry(
        method=i["method"],
        has_idempotency_key=i["has_idempotency_key"],
        retries_done=i["retries_done"],
        max_retries=i["max_retries"],
        max_wait_ms=i["max_wait_ms"],
        failure=failure_of(i["failure"]),
        random=lambda: float(i["random"]),
    )
    got: dict[str, Any] = (
        {"retry": True, "wait_ms": decision.wait_ms}
        if decision.retry
        else {"retry": False, "reason": decision.reason}
    )
    assert got == case["expected"]
    if decision.retry:
        assert type(decision.wait_ms) is int


def test_the_retry_after_vectors_are_a_conformance_suite() -> None:
    assert len(AFTER) >= 40
    assert len({c["name"] for c in AFTER}) == len(AFTER)
    assert sorted({next(iter(c["expected"])) for c in AFTER}) == ["absent", "seconds", "unreadable"]


@pytest.mark.parametrize("case", AFTER, ids=[c["name"] for c in AFTER])
def test_a_retry_after_vector(case: dict[str, Any]) -> None:
    read = parse_retry_after(case["input"]["header"], case["input"]["now_ms"])
    got: dict[str, Any] = (
        {"absent": True}
        if read is None
        else {"unreadable": True}
        if read.unreadable
        else {"seconds": read.seconds}
    )
    assert got == case["expected"]
