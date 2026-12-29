"""A 2xx answer that is not an object (or a list), and a page of ``list_all`` that is not a page,
are an ``invalid_response`` of the server, not a value handed to the caller or a crash in its loop
(R6PY-5, Fable audit round 6). A change of state whose answer cannot be read is unknown, with its
key (hard rule 5)."""

from __future__ import annotations

from typing import Any

import pytest

from conftest import KEY, Fake, reply
from levyrail import Client, LevyrailError


def setup(fake: Fake, *replies: Any) -> Client:
    fake.script(*replies)
    n = iter(range(1, 100))
    return Client(
        api_key=KEY,
        base_url=fake.url,
        max_retries=0,
        new_idempotency_key=lambda: f"key-{next(n)}",
    )


@pytest.mark.parametrize("body", [b"null", b"1", b'"ok"', b"true"])
def test_a_200_that_is_not_an_object_is_invalid_and_unknown_with_its_key(
    fake: Fake, body: bytes
) -> None:
    c = setup(fake, reply(200, body))
    with pytest.raises(LevyrailError) as e:
        c.actions.propose({"type": "x"})  # type: ignore[typeddict-item]
    assert (e.value.code, e.value.outcome_unknown, e.value.idempotency_key) == (
        "invalid_response",
        True,
        "key-1",
    )


def test_a_204_without_a_body_is_still_an_answer(fake: Fake) -> None:
    c = setup(fake, reply(204, b""))
    assert c.actions.get("01900000-0000-7000-8000-000000000000") is None


@pytest.mark.parametrize(
    "body",
    [
        {"next_cursor": None},
        {"data": "abc", "next_cursor": None},
        {"data": [], "next_cursor": ["a"]},
        {"data": [], "next_cursor": 5},
    ],
    ids=["no data", "data is text", "cursor is a list", "cursor is a number"],
)
def test_list_all_refuses_a_page_that_is_not_a_page(fake: Fake, body: dict[str, Any]) -> None:
    c = setup(fake, reply(200, body))
    with pytest.raises(LevyrailError) as e:
        list(c.actions.list_all())
    assert (e.value.code, e.value.status) == ("invalid_response", 200)
