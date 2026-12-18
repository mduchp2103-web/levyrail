"""``actions.undo`` (spec 4.1b, ADR-020 3.6; the route is planned): it sends a key like propose,
refuses a person's ``user:`` key before anything is sent, and surfaces what the API answers today
for a route that is not there yet (404 not_found) as the SDK's normal error, sent once."""

from __future__ import annotations

import pytest

from conftest import ID, KEY, Fake, Reply, problem, reply
from levyrail import Client, LevyrailError


def setup(fake: Fake, *replies: Reply) -> Client:
    fake.script(*replies)
    return Client(api_key=KEY, base_url=fake.url, new_idempotency_key=lambda: "made-by-the-sdk")


def test_undo_sends_a_key_the_sdk_made_or_the_callers_and_the_summary(fake: Fake) -> None:
    c = setup(fake, reply(201, {}), reply(201, {}))
    c.actions.undo(ID, {"summary": "wrong price"})
    c.actions.undo(ID, idempotency_key="mine-1")
    assert [(s.method, s.path, s.headers.get("Idempotency-Key")) for s in fake.seen] == [
        ("POST", f"/v1/actions/{ID}/undo", '"made-by-the-sdk"'),
        ("POST", f"/v1/actions/{ID}/undo", '"mine-1"'),
    ]


def test_undo_refuses_a_key_that_starts_with_user_before_anything_is_sent(fake: Fake) -> None:
    c = setup(fake)
    for bad in ["user:", "user:x"]:
        with pytest.raises(ValueError):
            c.actions.undo(ID, {}, idempotency_key=bad)
    assert fake.seen == []


def test_undo_surfaces_the_planned_routes_404_as_the_normal_error_sent_once(fake: Fake) -> None:
    c = setup(fake, problem(404, "not_found", False))
    with pytest.raises(LevyrailError) as e:
        c.actions.undo(ID)
    assert (e.value.status, e.value.code, e.value.retryable, e.value.attempts) == (
        404,
        "not_found",
        False,
        1,
    )
    assert len(fake.seen) == 1
