"""The retry rule as data (tests/contract/vectors/retry.json): the same cases the TypeScript SDK
passes, so the two cannot drift apart on when a request is sent again."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from levyrail import HttpFailure, NetworkFailure, ProblemFailure, decide_retry
from levyrail._retry import Failure, parse_retry_after

VECTORS = Path(__file__).resolve().parents[3] / "tests" / "contract" / "vectors" / "retry.json"
CASES: list[dict[str, Any]] = json.loads(VECTORS.read_text(encoding="utf-8"))["cases"]


def failure_of(raw: dict[str, Any]) -> Failure:
    if raw["kind"] == "network":
        return NetworkFailure()
    if raw["kind"] == "problem":
        return ProblemFailure(
            raw["retryable"],
            raw.get("retry_after_seconds"),
            raw.get("retry_after_unreadable", False),
        )
    return HttpFailure(
        raw["status"], raw.get("retry_after_seconds"), raw.get("retry_after_unreadable", False)
    )


def test_the_vectors_are_a_conformance_suite() -> None:
    assert len(CASES) >= 60
    assert len({case["name"] for case in CASES}) == len(CASES)


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_a_vector(case: dict[str, Any]) -> None:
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
    expected = case["expected"]
    if expected["retry"]:
        assert (decision.retry, decision.wait_ms) == (True, expected["wait_ms"])
    else:
        assert (decision.retry, decision.reason) == (False, expected["reason"])


def test_the_default_jitter_stays_between_half_and_the_whole_step() -> None:
    for _ in range(50):
        decision = decide_retry(
            method="GET",
            has_idempotency_key=False,
            retries_done=0,
            max_retries=2,
            max_wait_ms=10_000,
            failure=NetworkFailure(),
        )
        assert decision.wait_ms is not None
        assert 125 <= decision.wait_ms <= 250


AFTER = Path(__file__).resolve().parents[3] / "tests" / "contract" / "vectors" / "retry-after.json"
AFTER_CASES: list[dict[str, Any]] = json.loads(AFTER.read_text(encoding="utf-8"))["cases"]


def test_the_retry_after_vectors_are_a_conformance_suite() -> None:
    assert len(AFTER_CASES) >= 40
    assert len({case["name"] for case in AFTER_CASES}) == len(AFTER_CASES)
    assert {next(iter(case["expected"])) for case in AFTER_CASES} == {
        "absent",
        "seconds",
        "unreadable",
    }


@pytest.mark.parametrize("case", AFTER_CASES, ids=[case["name"] for case in AFTER_CASES])
def test_a_retry_after_vector(case: dict[str, Any]) -> None:
    read = parse_retry_after(case["input"]["header"], case["input"]["now_ms"])
    if read is None:
        assert case["expected"] == {"absent": True}
    elif read.unreadable:
        assert case["expected"] == {"unreadable": True}
    else:
        assert case["expected"] == {"seconds": read.seconds}
