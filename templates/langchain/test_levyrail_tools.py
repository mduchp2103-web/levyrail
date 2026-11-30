"""The LangChain tools against a fake transport: what a model can send, what reaches the API, and
what the model reads back."""

from __future__ import annotations

import json
from typing import Any

import pytest
from levyrail import (
    Client,
    HttpRequest,
    HttpResponse,
    LevyrailNetworkError,
    TransportError,
)
from levyrail_tools import _failure, levyrail_tools

KEY = "lr_test_agent_aaaaaaaaaaaa"
ID = "01900000-0000-7000-8000-000000000000"
PROPOSE: dict[str, Any] = {
    "type": "http.request",
    "payload": {
        "method": "POST",
        "url": "https://api.example.com/v1/orders",
        "summary": "x",
    },
    "estimate": {"amount_micros": "250000", "currency": "USD"},
    "expires_at": "2026-12-11T10:00:00Z",
}


def reply(body: object, status: int = 200) -> HttpResponse:
    return HttpResponse(
        status, {"content-type": "application/json"}, json.dumps(body).encode()
    )


class Fake:
    def __init__(self, *replies: HttpResponse | TransportError | Exception) -> None:
        self.replies = list(replies)
        self.seen: list[HttpRequest] = []

    def __call__(self, request: HttpRequest) -> HttpResponse:
        self.seen.append(request)
        nxt = self.replies.pop(0)
        if isinstance(nxt, Exception):
            raise nxt
        return nxt

    def tools(self) -> dict[str, Any]:
        client = Client(
            KEY,
            base_url="https://api.example.test",
            transport=self,
            sleep=lambda _s: None,
        )
        return {t.name: t for t in levyrail_tools(client)}


def test_three_tools_and_none_of_them_approves() -> None:
    tools = Fake().tools()
    assert sorted(tools) == ["check_budget", "get_receipt", "propose_action"]
    assert "Nothing is executed" in tools["propose_action"].description
    for tool in tools.values():
        schema = tool.get_input_schema().model_json_schema()
        assert schema.get("additionalProperties") is False, tool.name
        for name in schema["properties"]:
            assert not any(
                w in name
                for w in ("org", "client", "agent", "user", "tenant", "api_key")
            )


def test_a_proposal_reaches_the_api_with_a_key_and_comes_back_as_json() -> None:
    fake = Fake(reply({"action_id": ID}, 201))
    answer = fake.tools()["propose_action"].invoke(
        {**PROPOSE, "idempotency_key": "run-7"}
    )
    assert json.loads(answer) == {"action_id": ID}
    (sent,) = fake.seen
    assert (sent.method, sent.url) == ("POST", "https://api.example.test/v1/actions")
    assert sent.headers["Idempotency-Key"] == '"run-7"'
    assert sent.headers["Authorization"] == f"Bearer {KEY}"
    assert json.loads(sent.body or b"") == PROPOSE


def test_a_field_the_tool_does_not_have_is_refused_in_words_and_nothing_is_sent() -> (
    None
):
    fake = Fake(reply({}, 201))
    for field in ("org_id", "client_id", "agent_id", "user_id", "extra"):
        answer = fake.tools()["propose_action"].invoke({**PROPOSE, field: ID})
        error = json.loads(answer)["error"]
        assert error["code"] == "validation_failed"
        assert [e["path"] for e in error["errors"]] == [f"/{field}"]
    assert fake.seen == []


@pytest.mark.parametrize(
    "estimate",
    [
        {"amount_micros": 250000, "currency": "USD"},
        {"amount_micros": "0250000", "currency": "USD"},
        {"amount_micros": "-1", "currency": "USD"},
        {"amount_micros": "2.5", "currency": "USD"},
        {"amount_micros": "1", "currency": "usd"},
        {"amount_micros": "1"},
    ],
)
def test_money_is_a_canonical_string_and_the_currency_three_capitals(
    estimate: object,
) -> None:
    fake = Fake(reply({}, 201))
    answer = fake.tools()["propose_action"].invoke({**PROPOSE, "estimate": estimate})
    assert json.loads(answer)["error"]["code"] == "validation_failed"
    assert fake.seen == []


def test_the_api_s_problem_is_what_the_model_reads_and_the_key_is_not() -> None:
    problem = {
        "type": "t",
        "title": "Not found",
        "status": 404,
        "code": "not_found",
        "retryable": False,
        "remediation": "check the id",
    }
    fake = Fake(HttpResponse(404, {}, json.dumps(problem).encode()))
    answer = fake.tools()["get_receipt"].invoke({"action_id": ID})
    assert json.loads(answer) == {
        "error": {
            "code": "not_found",
            "status": 404,
            "retryable": False,
            "title": "Not found",
            "remediation": "check the id",
        }
    }
    assert KEY not in answer


def test_no_answer_is_a_network_error_and_an_unexpected_failure_says_nothing_of_itself() -> (
    None
):
    fake = Fake(
        TransportError(timed_out=False),
        TransportError(timed_out=False),
        TransportError(timed_out=False),
    )
    answer = json.loads(fake.tools()["check_budget"].invoke({}))
    assert answer == {
        "error": {"code": "network_error", "outcome_unknown": False, "timed_out": False}
    }
    broken = Fake(RuntimeError(f"boom {KEY}"))
    text = broken.tools()["check_budget"].invoke({"currency": "USD"})
    assert json.loads(text) == {"error": {"code": "internal_error"}}
    assert "boom" not in text and KEY not in text


def test_get_receipt_takes_only_a_uuid_and_check_budget_only_a_currency() -> None:
    fake = Fake(reply({}))
    for bad in ("", "../x", f"{ID}/cancel", ID + " ", "1"):
        answer = fake.tools()["get_receipt"].invoke({"action_id": bad})
        assert json.loads(answer)["error"]["code"] == "validation_failed"
    answer = fake.tools()["check_budget"].invoke({"currency": "usd"})
    assert json.loads(answer)["error"]["errors"][0]["path"] == "/currency"
    assert fake.seen == []
    ok = Fake(reply({"budget_id": ID}))
    assert json.loads(ok.tools()["check_budget"].invoke({"currency": "USD"})) == {
        "budget_id": ID
    }
    assert ok.seen[0].url.endswith("/v1/budget?currency=USD")


def test_an_outcome_that_is_unknown_is_said_so() -> None:
    unknown = LevyrailNetworkError(timed_out=True, outcome_unknown=True, attempts=1)
    assert _failure(unknown) == {
        "error": {"code": "network_error", "outcome_unknown": True, "timed_out": True}
    }


def test_a_proposal_that_got_no_answer_is_an_unknown_outcome_and_gives_its_key() -> (
    None
):
    down = TransportError(timed_out=False)
    fake = Fake(down, down, down, reply({"action_id": ID}, 201))
    tools = fake.tools()
    answer = json.loads(tools["propose_action"].invoke(PROPOSE))
    error = answer["error"]
    assert (error["code"], error["outcome_unknown"], error["timed_out"]) == (
        "network_error",
        True,
        False,
    )
    key = error["idempotency_key"]
    assert [r.headers["Idempotency-Key"] for r in fake.seen] == [f'"{key}"'] * 3
    # the model repeats the call with the same arguments and that key: that key is what is sent
    tools["propose_action"].invoke({**PROPOSE, "idempotency_key": key})
    assert fake.seen[3].headers["Idempotency-Key"] == f'"{key}"'
    assert KEY not in json.dumps(answer)
    assert "idempotency_key" in tools["propose_action"].description


def test_a_gateway_error_on_a_proposal_is_an_unknown_outcome_too() -> None:
    bad = HttpResponse(504, {}, b"gateway")
    fake = Fake(bad, bad, bad)
    error = json.loads(fake.tools()["propose_action"].invoke(PROPOSE))["error"]
    assert (error["code"], error["status"], error["outcome_unknown"]) == (
        "unknown",
        504,
        True,
    )
    assert isinstance(error["idempotency_key"], str)
    # a problem the API itself answered is a refusal: no unknown outcome, and no key to give
    refused = Fake(
        reply(
            {
                "type": "t",
                "title": "t",
                "status": 400,
                "code": "validation_failed",
                "retryable": False,
            },
            400,
        )
    )
    refusal = json.loads(refused.tools()["propose_action"].invoke(PROPOSE))["error"]
    assert "outcome_unknown" not in refusal and "idempotency_key" not in refusal
