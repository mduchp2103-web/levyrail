"""``undo_action`` (ADR-020 3.6, spec 4.1b), as the MCP server has it: one key per call, made here
so an unknown outcome can name it; the reply and the decision note; a refusal carries its
``reason``; a bad input is refused before anything is sent."""

from __future__ import annotations

import json
from typing import Any

import pytest

from conftest import ID, KEY, Fake, problem, reply
from levyrail import Client, LevyrailError, tools

UNDO = "01900000-0000-7000-8000-000000000001"
PENDING = {
    "action_id": UNDO,
    "snapshot_hash": "a" * 64,
    "policy": {"version": 3, "decision": "REQUIRE_APPROVAL"},
    "undoes": ID,
}


def client(fake: Fake, *replies: Any) -> Client:
    fake.script(*replies)
    return Client(api_key=KEY, base_url=fake.url, max_retries=0)


def first_line(r: tools.ToolResult) -> Any:
    return json.loads(r.content.split("\n")[0])


def test_it_proposes_the_undo_with_a_key_it_made_and_names_the_decision(fake: Fake) -> None:
    c = client(fake, reply(201, PENDING), reply(201, PENDING))
    r = tools.run_tool(c, "undo_action", {"action_id": ID, "summary": "wrong price"})
    assert not r.is_error
    assert first_line(r) == PENDING
    assert r.content.split("\n")[1] == (
        "A proposal is not permission. REQUIRE_APPROVAL: a person must still decide. "
        "Do not act on it until it is approved."
    )
    tools.run_tool(c, "undo_action", {"action_id": ID})
    assert [(s.method, s.path, json.loads(s.body or b"null")) for s in fake.seen] == [
        ("POST", f"/v1/actions/{ID}/undo", {"summary": "wrong price"}),
        ("POST", f"/v1/actions/{ID}/undo", {}),
    ]
    keys = [s.headers["Idempotency-Key"] for s in fake.seen]
    # one key per call: a second call is a new proposal, not a replay of the first
    assert all(k.startswith('"') for k in keys) and keys[0] != keys[1]


def test_an_unknown_outcome_hands_back_the_key_and_a_repeat_uses_it(fake: Fake) -> None:
    c = client(fake, "drop", reply(201, PENDING))
    first = tools.run_tool(c, "undo_action", {"action_id": ID})
    assert first.is_error
    err = first_line(first)
    assert err["outcome_unknown"] is True
    assert "Repeat the same call with the same idempotency_key" in first.content
    again = tools.run_tool(
        c, "undo_action", {"action_id": ID, "idempotency_key": err["idempotency_key"]}
    )
    assert not again.is_error
    assert fake.seen[1].headers["Idempotency-Key"] == fake.seen[0].headers["Idempotency-Key"]


def test_a_refusal_carries_its_reason_and_no_line_that_asks_for_a_repeat(fake: Fake) -> None:
    c = client(fake, problem(409, "not_undoable", False, reason="type_has_no_undo"))
    r = tools.run_tool(c, "undo_action", {"action_id": ID})
    assert r.is_error
    assert (first_line(r)["code"], first_line(r)["reason"]) == ("not_undoable", "type_has_no_undo")
    assert len(r.content.split("\n")) == 1


@pytest.mark.parametrize("value", [None, 1, ["is_undo"]])
def test_a_reason_that_is_absent_or_not_text_is_left_out(fake: Fake, value: object) -> None:
    extra = {} if value is None else {"reason": value}
    c = client(fake, problem(409, "not_undoable", False, **extra))
    with pytest.raises(LevyrailError) as e:
        c.actions.undo(ID)
    assert e.value.reason is None
    c = client(fake, problem(409, "not_undoable", False, **extra))
    assert "reason" not in first_line(tools.run_tool(c, "undo_action", {"action_id": ID}))


@pytest.mark.parametrize(
    "args",
    [
        {"action_id": "not-a-uuid"},
        {"action_id": ID, "summary": "two\nlines"},
        {"action_id": ID, "summary": "a\ttab"},
        {"action_id": ID, "summary": "line\u2028sep"},
        {"action_id": ID, "summary": ""},
        {"action_id": ID, "idempotency_key": "\u00e9"},
        {"action_id": ID, "org_id": ID},
        {},
    ],
)
def test_a_bad_input_is_refused_before_anything_is_sent(fake: Fake, args: dict[str, Any]) -> None:
    c = client(fake)
    r = tools.run_tool(c, "undo_action", args)
    assert r.is_error
    assert first_line(r)["code"] == "invalid_arguments"
    assert fake.seen == []


def test_a_persons_user_key_is_refused_as_invalid_request_sending_nothing(fake: Fake) -> None:
    c = client(fake)
    r = tools.run_tool(c, "undo_action", {"action_id": ID, "idempotency_key": "user:1:k"})
    assert (first_line(r)["code"], first_line(r)["outcome_unknown"]) == ("invalid_request", False)
    assert fake.seen == []
