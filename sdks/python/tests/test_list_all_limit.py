"""``list_all`` reads at most ``max_pages`` pages (1000 by default). Past them it raises and never
ends quietly: a caller that got no error has the whole list. Two-tenant data: N/A (fake server)."""

from __future__ import annotations

import pickle
from typing import Any

import pytest

from conftest import Fake, reply
from levyrail import Client, LevyrailError


def pages(fake: Fake, count: int, more: bool) -> Client:
    """``count`` pages of one action each; the last names a next page when ``more``."""
    fake.script(
        *(
            reply(
                200,
                {
                    "data": [{"action_id": str(i)}],
                    "next_cursor": f"c{i}" if more or i < count else None,
                },
            )
            for i in range(1, count + 1)
        )
    )
    return Client(api_key="lr_test", base_url=fake.url)


def read(c: Client, **options: Any) -> tuple[list[str], LevyrailError | None]:
    got: list[str] = []
    try:
        for a in c.actions.list_all(**options):
            got.append(a["action_id"])
    except LevyrailError as e:
        return got, e
    return got, None


def ids(count: int) -> list[str]:
    return [str(i) for i in range(1, count + 1)]


@pytest.mark.parametrize(("options", "limit"), [({}, 1000), ({"max_pages": 3}, 3)])
def test_more_pages_than_the_limit_raise_after_the_data_of_every_page_read(
    fake: Fake, options: dict[str, Any], limit: int
) -> None:
    got, e = read(pages(fake, limit, more=True), **options)
    assert got == ids(limit)
    assert len(fake.seen) == limit  # nothing is asked past the limit
    assert e is not None
    assert (e.code, e.status, e.retryable, e.outcome_unknown) == (
        "page_limit_reached",
        200,
        False,
        False,
    )
    # it says that it stopped, where, that there is more, and what to do
    assert str(e) == (
        f"page_limit_reached: list_all stopped at its limit, max_pages={limit}, "
        "and the list is not complete. "
        "Pass a larger max_pages to read more."
    )
    assert str(pickle.loads(pickle.dumps(e))) == str(e)  # noqa: S301


@pytest.mark.parametrize(("options", "limit"), [({}, 1000), ({"max_pages": 1}, 1)])
def test_a_list_that_ends_on_the_last_page_allowed_is_complete(
    fake: Fake, options: dict[str, Any], limit: int
) -> None:
    assert read(pages(fake, limit, more=False), **options) == (ids(limit), None)


def test_a_larger_limit_reads_past_the_default(fake: Fake) -> None:
    assert read(pages(fake, 1001, more=False), max_pages=1001) == (ids(1001), None)


def test_a_cursor_repeated_on_the_last_page_allowed_is_the_servers_fault(fake: Fake) -> None:
    c = Client(api_key="lr_test", base_url=fake.url)
    fake.default = reply(200, {"data": [], "next_cursor": "same"})
    got, e = read(c, max_pages=2)
    assert (got, e is not None and e.code) == ([], "invalid_response")


@pytest.mark.parametrize("bad", [0, -1, 1.0, 2.5, float("inf"), "5", None, True])
def test_a_limit_that_is_no_whole_number_from_1_is_refused_at_the_call(
    fake: Fake, bad: Any
) -> None:
    c = pages(fake, 1, more=False)
    with pytest.raises(ValueError, match="max_pages must be a whole number, 1 or more"):
        c.actions.list_all(max_pages=bad)  # at the call, before anything is iterated
    assert fake.seen == []


def test_the_limit_is_given_by_name_only(fake: Fake) -> None:
    with pytest.raises(TypeError):
        pages(fake, 1, more=False).actions.list_all(None, 5)  # type: ignore[call-arg]
    assert fake.seen == []
