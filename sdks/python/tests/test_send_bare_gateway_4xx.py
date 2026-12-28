"""A bare 408 or 499 (a gateway giving up on a request it may have passed on) is not proof that a
change of state was not done: the call is reported unknown, and a call without a key is not sent
again (R6PY-4, Fable audit round 6; hard rule 5). Any other bare 4xx stays a refusal."""

from __future__ import annotations

import pytest

from conftest import Fake, reply
from test_send import CREATE, GET, PLAIN, fails, gw, setup


@pytest.mark.parametrize("status", [408, 499])
def test_a_bare_408_or_499_on_a_change_of_state_is_unknown_and_not_resent(
    fake: Fake, status: int
) -> None:
    s, _ = setup(fake, gw(status), gw(200))
    e = fails(s, PLAIN)
    assert (e.code, e.status, e.outcome_unknown, e.idempotency_key, len(fake.seen)) == (
        "unknown",
        status,
        True,
        None,
        1,
    )


@pytest.mark.parametrize("status", [408, 499])
def test_a_read_is_not_unknown_after_a_bare_408_or_499(fake: Fake, status: int) -> None:
    s, _ = setup(fake, gw(status), gw(status), gw(status))
    assert fails(s, GET).outcome_unknown is False


def test_a_keyed_create_answered_499_reports_unknown_with_its_key(fake: Fake) -> None:
    s, _ = setup(fake, gw(499), gw(499), gw(499))
    e = fails(s, CREATE)
    assert e.outcome_unknown is True and e.idempotency_key == "key-1" and len(fake.seen) == 1


@pytest.mark.parametrize("status", [408, 499, 503])
def test_an_oversized_bare_gateway_answer_to_a_write_is_unknown_too(
    fake: Fake, status: int
) -> None:
    big = reply(status, b"x" * (1024 * 1024 + 10), **{"Content-Type": "text/html"})
    s, _ = setup(fake, big)
    e = fails(s, PLAIN)
    assert (e.code, e.outcome_unknown, len(fake.seen)) == ("invalid_response", True, 1)


def test_a_bare_1xx_final_answer_to_a_write_is_unknown_and_not_resent(fake: Fake) -> None:
    s, _ = setup(fake, gw(103), gw(200))
    e = fails(s, PLAIN)
    assert (e.status, e.outcome_unknown, len(fake.seen)) == (103, True, 1)
