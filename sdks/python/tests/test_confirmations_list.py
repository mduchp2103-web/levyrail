"""The confirmation lists (docs/api-spec-v1.md section 6.6j, ADR-034 section 3), as
packages/sdk-ts/test/confirmations-list.test.ts: the API's answer unchanged, for each key its own,
and no way to confirm from here. Two tenants."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest

from conftest import ID, KEY, Fake, problem, reply
from levyrail import Client, LevyrailError

KEY_B = "lr_test_efgh5678_" + "B" * 43


def client(fake: Fake, key: str = KEY) -> Client:
    return Client(api_key=key, base_url=fake.url, sleep=lambda _ms: None)


LISTS: dict[str, Callable[[Client, Any], Any]] = {
    "action": lambda c, id: c.actions.confirmations(id),
    "verification": lambda c, id: c.get_verification_confirmations(id),
}
each_list = pytest.mark.parametrize("kind", list(LISTS))


def withdrawn(kind: str) -> dict[str, Any]:
    """A confirmation that was withdrawn: two rows, one state."""
    row = {
        "id": "01900000-0000-7000-8000-000000000001",
        "receipt_kind": kind,
        "receipt_id": ID,
        "receipt_version": 1,
        "as": "agency",
        "channel": "session",
        "withdraws": None,
        "confirmed_at": "2027-01-04T10:00:01.000Z",
        "signature_status": "pending",
        "signatures": [],
        "anchors": [],
        "address_changed_since_confirmation": False,
    }
    second = {
        **row,
        "id": "01900000-0000-7000-8000-000000000002",
        "withdraws": row["id"],
        "confirmed_at": "2027-01-04T10:00:02.000Z",
    }
    state = [{"confirmation_id": row["id"], "as": "agency", "status": "withdrawn"}]
    return {"data": [row, second], "state": state}


@each_list
def test_a_list_is_the_apis_answer_and_a_withdrawn_one_keeps_both_rows(
    fake: Fake, kind: str
) -> None:
    fake.script(reply(200, withdrawn(kind)))
    assert LISTS[kind](client(fake), ID) == withdrawn(kind)
    [req] = fake.seen
    assert (req.method, req.path, req.body) == ("GET", f"/v1/{kind}s/{ID}/confirmations", b"")
    assert "Idempotency-Key" not in req.headers


@each_list
def test_each_key_asks_for_itself_and_another_tenant_gets_the_apis_404(
    fake: Fake, kind: str
) -> None:
    fake.script(reply(200, withdrawn(kind)), problem(404, "not_found", False))
    LISTS[kind](client(fake), ID)
    with pytest.raises(LevyrailError) as e:
        LISTS[kind](client(fake, KEY_B), ID)
    assert (e.value.status, e.value.code, e.value.attempts) == (404, "not_found", 1)
    assert [s.headers["Authorization"] for s in fake.seen] == [f"Bearer {KEY}", f"Bearer {KEY_B}"]


@each_list
@pytest.mark.parametrize("bad", ["../x", "", "a/b", None])
def test_an_id_is_checked_before_anything_is_sent(fake: Fake, kind: str, bad: Any) -> None:
    with pytest.raises(ValueError):
        LISTS[kind](client(fake), bad)
    assert fake.seen == []
