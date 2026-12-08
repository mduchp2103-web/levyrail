"""``report_result`` of the function-calling tools: the execution token is asked for and used
inside one call and never reaches the model (docs/integrations/mcp-server.md, "The fourth tool")."""

from __future__ import annotations

import json
from typing import Any

import pytest

from conftest import ID, KEY, Fake, problem, reply
from levyrail import Client, tools

TOKEN = "tok_" + "Z" * 43
ARGS: dict[str, Any] = {"action_id": ID, "outcome": "succeeded"}
ISSUED = {
    "action_id": ID,
    "execution_token": TOKEN,
    "expires_at": "2099-01-01T00:00:00Z",
    "snapshot_hash": "a" * 64,
}
REPORTED = {
    "action_id": ID,
    "execution_status": "SUCCEEDED",
    "evidence_level": "self_reported",
    "late": False,
    "cost": {"state": "unknown"},
}


def client(fake: Fake, *replies: Any) -> Client:
    fake.script(*replies)
    return Client(api_key=KEY, base_url=fake.url, max_retries=0)


def key_of(seen: Any) -> str:
    """The ``Idempotency-Key`` header as the SDK sends it: a quoted string."""
    return str(seen.headers["Idempotency-Key"]).strip('"')


def first_line(r: tools.ToolResult) -> Any:
    return json.loads(r.content.split("\n")[0])


def test_one_call_asks_for_the_token_then_reports_with_keys_from_the_action(fake: Fake) -> None:
    c = client(fake, reply(201, ISSUED), reply(201, REPORTED))
    r = tools.run_tool(c, "report_result", {**ARGS, "external_action_id": "ext-1"}, api_key=KEY)
    assert not r.is_error
    assert json.loads(r.content) == REPORTED
    assert [s.path for s in fake.seen] == [
        f"/v1/actions/{ID}/execution-token",
        f"/v1/actions/{ID}/result",
    ]
    assert key_of(fake.seen[0]) == f"mcp-token-{ID}"
    assert key_of(fake.seen[1]) == f"mcp-result-{ID}"
    body = json.loads(fake.seen[1].body)
    assert body == {
        "execution_token": TOKEN,
        "outcome": "succeeded",
        "external_action_id": "ext-1",
        "cost": {"state": "unknown"},  # left out: recorded unknown, never 0
    }
    assert TOKEN not in r.content


def test_a_reported_cost_is_sent_as_the_strings_it_was_given(fake: Fake) -> None:
    items = [{"provider_id": "acme", "provider_request_id": "r-1", "amount_micros": "120000"}]
    c = client(fake, reply(201, ISSUED), reply(201, REPORTED))
    r = tools.run_tool(c, "report_result", {**ARGS, "cost": {"state": "reported", "items": items}})
    assert not r.is_error
    assert json.loads(fake.seen[1].body)["cost"] == {"state": "reported", "items": items}


def test_the_token_is_taken_out_of_an_answer_that_echoes_it(fake: Fake) -> None:
    echo = problem(422, "validation_failed", False, detail=f"bad token {TOKEN}")
    c = client(fake, reply(201, ISSUED), echo)
    r = tools.run_tool(c, "report_result", ARGS, api_key=KEY)
    assert r.is_error
    assert TOKEN not in r.content
    assert first_line(r)["step"] == "report"


def test_a_refused_token_names_the_step_and_nothing_is_reported(fake: Fake) -> None:
    c = client(fake, problem(409, "token_already_issued", False))
    r = tools.run_tool(c, "report_result", ARGS)
    assert r.is_error
    err = first_line(r)
    assert (err["code"], err["step"], err["outcome_unknown"]) == (
        "token_already_issued",
        "token",
        False,
    )
    assert len(fake.seen) == 1


def test_an_unknown_outcome_of_the_report_says_to_repeat_the_same_call(fake: Fake) -> None:
    c = client(fake, reply(201, ISSUED), "drop", reply(200, ISSUED), reply(201, REPORTED))
    first = tools.run_tool(c, "report_result", ARGS)
    err = first_line(first)
    assert (first.is_error, err["step"], err["outcome_unknown"]) == (True, "report", True)
    assert "same input" in first.content
    assert "Do not make a new proposal" not in first.content  # the text of propose_action
    assert err["idempotency_key"] == f"mcp-result-{ID}"
    again = tools.run_tool(c, "report_result", ARGS)
    assert not again.is_error
    keys = [key_of(s) for s in fake.seen]
    assert keys == [f"mcp-token-{ID}", f"mcp-result-{ID}", f"mcp-token-{ID}", f"mcp-result-{ID}"]


def test_an_unknown_outcome_of_the_token_step_names_that_step(fake: Fake) -> None:
    c = client(fake, "drop")
    r = tools.run_tool(c, "report_result", ARGS)
    err = first_line(r)
    assert (err["step"], err["outcome_unknown"]) == ("token", True)
    assert "token step is unknown" in r.content


def test_a_reply_without_a_token_is_an_unknown_outcome_of_the_token_step(fake: Fake) -> None:
    c = client(fake, reply(201, {"action_id": ID}))
    r = tools.run_tool(c, "report_result", ARGS)
    err = first_line(r)
    assert (err["step"], err["outcome_unknown"]) == ("token", True)
    assert len(fake.seen) == 1


@pytest.mark.parametrize(
    "bad",
    [
        {**ARGS, "execution_token": "x"},  # no token field
        {**ARGS, "ttl_seconds": 60},  # no ttl
        {**ARGS, "x402": {}},  # no x402 block
        {**ARGS, "outcome": "done"},
        {**ARGS, "external_action_id": "has space"},
        {**ARGS, "cost": {"state": "reported"}},  # items go with reported
        {**ARGS, "cost": {"state": "unknown", "items": []}},  # and only with it
        {**ARGS, "cost": {"state": "reported", "items": [{"provider_id": "a"}]}},
        {
            **ARGS,
            "cost": {
                "state": "reported",
                "items": [
                    {"provider_id": "a", "provider_request_id": "r", "amount_micros": 120000}
                ],
            },
        },
        {
            **ARGS,
            "cost": {
                "state": "reported",
                "items": [
                    {
                        "provider_id": "a",
                        "provider_request_id": "r",
                        "amount_micros": "9223372036854775808",
                    }
                ],
            },
        },
        {
            **ARGS,
            "cost": {
                "state": "reported",
                "items": [{"provider_id": "a", "provider_request_id": "r", "amount_micros": "1"}]
                * 51,
            },
        },
    ],
)
def test_an_input_that_does_not_match_is_refused_before_any_request(fake: Fake, bad: Any) -> None:
    r = tools.run_tool(client(fake), "report_result", bad)
    assert (r.is_error, first_line(r)["code"]) == (True, "invalid_arguments")
    assert fake.seen == []
