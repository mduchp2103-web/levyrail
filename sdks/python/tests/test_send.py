"""The call with its retries against a local fake server (docs/api-spec-v1.md 1.6 to 1.8): what is
sent again, with which key, after how long, and what the error says when it stops
(packages/sdk-ts/test/send.test.ts)."""

from __future__ import annotations

import calendar
from typing import Any

import pytest

from conftest import KEY, Fake, problem, reply
from levyrail import LevyrailError, LevyrailNetworkError
from levyrail._send import Sender
from levyrail._transport import Call

GET = Call("GET", "/v1/usage")
CREATE = Call("POST", "/v1/actions", body={"a": 1}, creates=True)
PLAIN = Call("POST", "/v1/actions/x/cancel", body={})
DOWN = "drop"
AT = calendar.timegm((2026, 12, 2, 10, 0, 0)) * 1000 + 400


def setup(fake: Fake, *replies: Any, **over: Any) -> tuple[Sender, list[float]]:
    fake.script(*replies)
    fake.seen.clear()
    slept: list[float] = []
    n = iter(range(1, 100))
    args: dict[str, Any] = {"api_key": KEY, "base_url": fake.url, "sleep": slept.append}
    args |= {"new_idempotency_key": lambda: f"key-{next(n)}", "now": lambda: AT}
    return Sender(**(args | over)), slept


def fails(sender: Sender, call: Call) -> Any:
    with pytest.raises((LevyrailError, LevyrailNetworkError)) as e:
        sender.send(call)
    return e.value


def gw(status: int, **headers: str) -> Any:
    return reply(status, b"<html/>", **{"Content-Type": "text/html", **headers})


def test_a_body_nested_past_what_can_be_written_is_refused_before_anything_is_sent(
    fake: Fake,
) -> None:
    s, _ = setup(fake, reply(201, {}))
    deep: Any = 1
    for _ in range(100_000):
        deep = [deep]
    for body in ({"payload": {"a": deep}}, {"payload": {"a": float("inf")}}):
        with pytest.raises(ValueError):
            s.send(Call("POST", "/v1/actions", body=body, creates=True))
    assert fake.seen == []


def test_a_get_is_resent_and_a_create_with_the_same_key_and_body(fake: Fake) -> None:
    s, slept = setup(fake, DOWN, reply(200, {"plan": "free"}))
    assert s.send(GET) == {"plan": "free"}
    assert len(fake.seen) == 2 and len(slept) == 1 and slept[0] > 0
    s, _ = setup(fake, DOWN, problem(503, "service_unavailable", True), reply(201, {"ok": 1}))
    assert s.send(CREATE) == {"ok": 1}
    assert {x.headers["Idempotency-Key"] for x in fake.seen} == {'"key-1"'}
    assert len(fake.seen) == 3 and len({x.body for x in fake.seen}) == 1


def test_a_change_of_state_without_a_key_is_never_resent(fake: Fake) -> None:
    s, _ = setup(fake, DOWN, reply())
    e = fails(s, PLAIN)
    assert isinstance(e, LevyrailNetworkError)
    assert (e.outcome_unknown, e.timed_out, e.attempts, e.idempotency_key) == (True, False, 1, None)
    assert len(fake.seen) == 1
    s, _ = setup(fake, problem(409, "policy_changed", True), reply())
    p = fails(s, PLAIN)
    assert (p.code, p.retryable, p.attempts, p.outcome_unknown) == (
        "policy_changed",
        True,
        1,
        False,
    )
    ks = Call("POST", "/v1/kill-switch", body={"scope": "org"})  # the safe side of 1.8
    for call in [ks, Call("DELETE", "/v1/x"), Call("DELETE", "/v1/x", creates=True)]:
        s, _ = setup(fake, DOWN, reply())
        assert fails(s, call).outcome_unknown is True
        assert len(fake.seen) == 1


def test_a_create_out_of_retries_is_unknown_and_hands_the_key_back(fake: Fake) -> None:
    s, _ = setup(fake, DOWN, DOWN, DOWN, max_retries=2)
    e = fails(s, CREATE)
    assert (e.outcome_unknown, e.attempts, e.idempotency_key, len(fake.seen)) == (
        True,
        3,
        "key-1",
        3,
    )
    s, _ = setup(fake, reply())
    s.send(
        Call("POST", "/v1/actions", body={"a": 1}, creates=True, idempotency_key=e.idempotency_key)
    )
    assert fake.seen[0].headers["Idempotency-Key"] == '"key-1"'
    s, _ = setup(fake, DOWN, max_retries=0)
    r = fails(s, GET)
    assert (r.outcome_unknown, r.idempotency_key) == (False, None)


def test_a_bare_gateway_5xx_on_a_change_of_state_is_unknown(fake: Fake) -> None:
    for status in [500, 502, 503, 504]:
        s, _ = setup(fake, gw(status), reply())
        e = fails(s, PLAIN)
        got = (e.code, e.status, e.outcome_unknown, e.idempotency_key, len(fake.seen))
        assert got == ("unknown", status, True, None, 1)
    s, _ = setup(fake, gw(504), gw(504), gw(504))
    e = fails(s, CREATE)
    assert (e.outcome_unknown, e.idempotency_key, e.attempts, len(fake.seen)) == (
        True,
        "key-1",
        3,
        3,
    )
    s, _ = setup(fake, gw(404), gw(502), gw(502), gw(502))
    assert fails(s, PLAIN).outcome_unknown is False
    read = fails(s, GET)
    assert (read.code, read.status, read.attempts, read.outcome_unknown) == (
        "unknown",
        502,
        3,
        False,
    )


def test_a_refusal_of_the_api_is_not_unknown_and_a_2xx_is_never_resent(fake: Fake) -> None:
    s, _ = setup(fake, *[problem(429, "rate_limited", True)] * 3)
    e = fails(s, CREATE)
    assert (e.code, e.outcome_unknown, e.idempotency_key, e.attempts) == (
        "rate_limited",
        False,
        "key-1",
        3,
    )
    s, _ = setup(fake, problem(400, "validation_failed", False), reply())
    e = fails(s, CREATE)
    assert (e.code, e.attempts, len(fake.seen)) == ("validation_failed", 1, 1)
    pending = {"execution": {"status": "UNKNOWN"}, "retryable": True}
    s, _ = setup(fake, reply(202, pending), reply())
    assert s.send(CREATE) == pending and len(fake.seen) == 1
    s, _ = setup(fake, reply(307, Location="/"), reply())
    e = fails(s, CREATE)
    assert (e.code, e.outcome_unknown, len(fake.seen)) == ("unexpected_redirect", False, 1)


def test_an_attempt_times_out_and_then_the_same_rules_apply(fake: Fake) -> None:
    s, _ = setup(fake, "hang", "hang", "hang", timeout_ms=50)
    e = fails(s, GET)
    assert isinstance(e, LevyrailNetworkError)
    assert (e.timed_out, e.attempts, len(fake.seen)) == (True, 3, 3)
    s, _ = setup(fake, "hang", timeout_ms=50, max_retries=0)
    e = fails(s, CREATE)
    assert (e.timed_out, e.outcome_unknown, e.attempts) == (True, True, 1)


def test_it_waits_what_retry_after_says_and_leaves_a_long_or_unreadable_one(fake: Fake) -> None:
    limited = problem(429, "rate_limited", True)
    assert isinstance(limited, tuple)
    s, slept = setup(fake, (429, limited[1], {**limited[2], "Retry-After": "3"}), reply())
    s.send(GET)
    assert slept == [3000]
    quota = problem(429, "quota_exceeded", True)
    assert isinstance(quota, tuple)
    s, slept = setup(fake, (429, quota[1], {**quota[2], "Retry-After": "3600"}), reply())
    e = fails(s, GET)
    got = (e.code, e.retry_after_seconds, e.attempts, len(fake.seen), slept)
    assert got == ("quota_exceeded", 3600, 1, 1, [])
    s, slept = setup(fake, gw(503, **{"Retry-After": "Wed, 02 Dec 2026 10:00:05 GMT"}), reply())
    s.send(GET)
    assert slept == [5000]  # 4.6 s rounded up
    for header in ["Wed, 02 Dec 2026 11:00:00 GMT", "soon", "-1", "1.5"]:
        s, _ = setup(fake, gw(503, **{"Retry-After": header}), reply())
        assert (fails(s, GET).status, len(fake.seen)) == (503, 1)


def test_the_real_timer_is_used_when_none_is_given(fake: Fake) -> None:
    s, _ = setup(fake, DOWN, DOWN, reply(200, {"ok": 1}), max_wait_ms=1, sleep=None)
    assert s.send(GET) == {"ok": 1}


@pytest.mark.parametrize(
    "later",
    [problem(409, "conflict", False), gw(404), reply(302, Location="/"), reply(200, b"<html/>")],
)
def test_an_earlier_attempt_with_no_answer_is_not_forgotten(fake: Fake, later: Any) -> None:
    s, _ = setup(fake, DOWN, later)
    e = fails(s, CREATE)
    assert (e.outcome_unknown, e.attempts, e.idempotency_key) == (True, 2, "key-1")


def test_unknown_survives_a_retryable_answer_and_is_not_invented(fake: Fake) -> None:
    s, _ = setup(fake, DOWN, problem(429, "rate_limited", True), problem(409, "conflict", False))
    e = fails(s, CREATE)
    got = (e.code, e.attempts, e.outcome_unknown, e.idempotency_key, len(fake.seen))
    assert got == ("conflict", 3, True, "key-1", 3)
    s, _ = setup(fake, DOWN, problem(404, "not_found", False))
    assert fails(s, GET).outcome_unknown is False
    s, _ = setup(fake, problem(409, "conflict", False))
    assert fails(s, CREATE).outcome_unknown is False


def test_options_that_would_resend_without_end_are_refused(fake: Fake) -> None:
    for retries in [-1, 1.5, 11, float("nan"), float("inf"), True]:
        with pytest.raises(ValueError):
            setup(fake, max_retries=retries)
    for wait in [-1, float("nan"), float("inf"), 86_400_001, 1e300, True]:
        with pytest.raises(ValueError):
            setup(fake, max_wait_ms=wait)
    setup(fake, max_retries=10, max_wait_ms=86_400_000)
    s, _ = setup(fake, max_retries=0, max_wait_ms=0)
    assert KEY not in repr(s)
    with pytest.raises(ValueError):
        s.send(Call("GET", "/v1/actions/{id}", id=".."))
    assert fake.seen == []
