"""A bare JSON list is no answer of any route: the API answers an object (checked against
``apps/api/openapi.json``: no 2xx response is an array), so a 2xx list is an
``invalid_response``, and for a change of state it is unknown, with its key (R7-C16-1, Fable audit
round 7; hard rule 5)."""

from __future__ import annotations

import pytest

from conftest import KEY, Fake, reply
from levyrail import Client, LevyrailError


def _client(fake: Fake, *replies: object) -> Client:
    # the default retries: an unreadable answer to a change of state must still go out only once
    fake.script(*replies)  # type: ignore[arg-type]
    n = iter(range(1, 100))
    return Client(api_key=KEY, base_url=fake.url, new_idempotency_key=lambda: f"key-{next(n)}")


@pytest.mark.parametrize("body", [b"[]", b'["x"]', b'[{"action_id": "a"}]'])
def test_a_list_answering_a_create_is_invalid_unknown_and_sent_once(
    fake: Fake, body: bytes
) -> None:
    c = _client(fake, reply(201, body), reply(201, body))
    with pytest.raises(LevyrailError) as e:
        c.actions.propose({"type": "x"})  # type: ignore[typeddict-item]
    assert (e.value.code, e.value.outcome_unknown, e.value.idempotency_key) == (
        "invalid_response",
        True,
        "key-1",
    )
    assert len(fake.seen) == 1


def test_a_list_answering_a_read_is_invalid_and_not_unknown(fake: Fake) -> None:
    c = _client(fake, reply(200, b"[]"))
    with pytest.raises(LevyrailError) as e:
        c.actions.get("01900000-0000-7000-8000-000000000000")
    assert (e.value.code, e.value.outcome_unknown) == ("invalid_response", False)


def test_an_object_is_still_the_answer(fake: Fake) -> None:
    c = _client(fake, reply(200, {"action_id": "a"}))
    got: object = c.actions.get("01900000-0000-7000-8000-000000000000")
    assert got == {"action_id": "a"}


def test_a_201_list_for_the_propose_tool_never_reads_as_allowed_and_keeps_its_key(
    fake: Fake,
) -> None:
    # the gate's condition for the one merged test that used a list (rule 9 OK 8135890641)
    from levyrail import tools
    from test_tools import ARGS

    c = _client(fake, reply(201, b'["ALLOW"]'), reply(201, b'["ALLOW"]'))
    result = tools.run_tool(c, "propose_action", ARGS)
    assert result.is_error
    assert "ALLOW: policy allows" not in result.content
    assert '"outcome_unknown":true' in result.content
    sent = fake.seen[0].headers["Idempotency-Key"].strip('"')
    assert f'"idempotency_key":"{sent}"' in result.content
    assert len(fake.seen) == 1  # never sent a second time
