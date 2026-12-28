"""The LangChain tools against a stand-in of the API on localhost: what a model can send, what
reaches the API, and what the model reads back. The real SDK is used, not a fake of it."""

from __future__ import annotations

import json
import re
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

import pytest
from levyrail import Client, LevyrailNetworkError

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
Reply = tuple[int, object] | None  # None: the connection is dropped without an answer


class Api:
    """A stand-in of the API: answers what it was told, in order, and records what it was sent."""

    def __init__(self) -> None:
        self.replies: list[Reply] = []
        self.seen: list[dict[str, Any]] = []
        api = self

        class Handler(BaseHTTPRequestHandler):
            def handle_one(self) -> None:
                size = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(size) if size else b""
                api.seen.append(
                    {
                        "method": self.command,
                        "path": self.path,
                        "headers": {k.lower(): v for k, v in self.headers.items()},
                        "body": json.loads(body) if body else None,
                    }
                )
                reply = api.replies.pop(0)
                if reply is None:
                    self.connection.close()
                    return
                status, payload = reply
                data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
                self.send_response(status)
                self.send_header(
                    "content-type",
                    "application/problem+json"
                    if status >= 400 and not isinstance(payload, bytes)
                    else "application/json",
                )
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = handle_one

            def log_message(self, *_: object) -> None:
                pass

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(
            target=lambda: self.server.serve_forever(poll_interval=0.01), daemon=True
        ).start()

    def tools(self, *replies: Reply) -> dict[str, Any]:
        self.replies = list(replies)
        self.client = Client(
            api_key=KEY,
            base_url=f"http://127.0.0.1:{self.server.server_port}",
            sleep=lambda _s: None,
        )
        return {t.name: t for t in levyrail_tools(self.client)}


@pytest.fixture
def api() -> Iterator[Api]:
    stand_in = Api()
    yield stand_in
    stand_in.server.shutdown()
    stand_in.server.server_close()


def problem(status: int, code: str, retryable: bool = False, **more: object) -> Reply:
    body = {
        "type": "t",
        "title": "T",
        "status": status,
        "code": code,
        "retryable": retryable,
    }
    return status, {**body, **more}


def test_three_tools_and_none_of_them_approves(api: Api) -> None:
    tools = api.tools()
    assert sorted(tools) == ["check_budget", "get_receipt", "propose_action"]
    assert "Nothing is executed" in tools["propose_action"].description
    for tool in tools.values():
        schema = tool.get_input_schema().model_json_schema()
        assert schema.get("additionalProperties") is False, tool.name
        for name in schema["properties"]:
            assert not any(
                w in name for w in ("org", "client", "agent", "user", "tenant", "api_key")
            )


def test_a_proposal_reaches_the_api_with_a_key_and_comes_back_as_json(api: Api) -> None:
    tools = api.tools((201, {"action_id": ID}))
    answer = tools["propose_action"].invoke({**PROPOSE, "idempotency_key": "run-7"})
    assert json.loads(answer) == {"action_id": ID}
    (sent,) = api.seen
    assert (sent["method"], sent["path"]) == ("POST", "/v1/actions")
    assert sent["headers"]["idempotency-key"] == '"run-7"'
    assert sent["headers"]["authorization"] == f"Bearer {KEY}"
    assert sent["body"] == PROPOSE


def test_a_proposal_without_a_key_still_carries_one(api: Api) -> None:
    api.tools((201, {"action_id": ID}))["propose_action"].invoke(PROPOSE)
    assert api.seen[0]["headers"]["idempotency-key"].strip('"') != ""


def test_a_field_the_tool_does_not_have_is_refused_in_words_and_nothing_is_sent(
    api: Api,
) -> None:
    tools = api.tools()
    for field in ("org_id", "client_id", "agent_id", "user_id", "extra"):
        answer = tools["propose_action"].invoke({**PROPOSE, field: ID})
        error = json.loads(answer)["error"]
        assert error["code"] == "validation_failed"
        assert [e["path"] for e in error["errors"]] == [f"/{field}"]
    assert api.seen == []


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
    api: Api, estimate: object
) -> None:
    answer = api.tools()["propose_action"].invoke({**PROPOSE, "estimate": estimate})
    assert json.loads(answer)["error"]["code"] == "validation_failed"
    assert api.seen == []


def test_the_api_s_problem_is_what_the_model_reads_and_the_key_is_not(api: Api) -> None:
    tools = api.tools(problem(404, "not_found", remediation="check the id", title="Not found"))
    answer = tools["get_receipt"].invoke({"action_id": ID})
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


def test_a_read_that_got_no_answer_is_a_network_error_with_no_unknown_outcome(
    api: Api,
) -> None:
    answer = json.loads(api.tools(None, None, None)["check_budget"].invoke({}))
    assert answer == {
        "error": {"code": "network_error", "outcome_unknown": False, "timed_out": False}
    }


def test_an_unexpected_failure_says_nothing_of_itself(api: Api) -> None:
    broken = api.tools()["check_budget"]

    def boom(*_a: object, **_k: object) -> object:
        raise RuntimeError(f"boom {KEY}")

    api.client.budget.get = boom  # type: ignore[assignment]
    text = broken.invoke({"currency": "USD"})
    assert json.loads(text) == {"error": {"code": "internal_error"}}
    assert "boom" not in text and KEY not in text


def test_get_receipt_takes_only_a_uuid_and_check_budget_only_a_currency(
    api: Api,
) -> None:
    tools = api.tools()
    for bad in ("", "../x", f"{ID}/cancel", ID + " ", "1"):
        answer = tools["get_receipt"].invoke({"action_id": bad})
        assert json.loads(answer)["error"]["code"] == "validation_failed"
    answer = tools["check_budget"].invoke({"currency": "usd"})
    assert json.loads(answer)["error"]["errors"][0]["path"] == "/currency"
    assert api.seen == []
    ok = api.tools((200, {"budget_id": ID}))["check_budget"]
    assert json.loads(ok.invoke({"currency": "USD"})) == {"budget_id": ID}
    assert api.seen[0]["path"] == "/v1/budget?currency=USD"
    api.tools((200, {"budget_id": ID}))["check_budget"].invoke({})
    assert api.seen[1]["path"] == "/v1/budget"


def test_an_outcome_that_is_unknown_is_said_so() -> None:
    unknown = LevyrailNetworkError(timed_out=True, outcome_unknown=True, attempts=1)
    assert _failure(unknown) == {
        "error": {"code": "network_error", "outcome_unknown": True, "timed_out": True}
    }


def test_a_proposal_that_got_no_answer_is_an_unknown_outcome_and_gives_its_key(
    api: Api,
) -> None:
    tools = api.tools(None, None, None, (201, {"action_id": ID}))
    answer = json.loads(tools["propose_action"].invoke(PROPOSE))
    error = answer["error"]
    assert (error["code"], error["outcome_unknown"], error["timed_out"]) == (
        "network_error",
        True,
        False,
    )
    key = error["idempotency_key"]
    keys = [r["headers"]["idempotency-key"] for r in api.seen]
    assert keys == [f'"{key}"'] * 3  # the SDK's own resends: one key, one body
    # the model repeats the call with the same arguments and that key
    tools["propose_action"].invoke({**PROPOSE, "idempotency_key": key})
    assert api.seen[3]["headers"]["idempotency-key"] == f'"{key}"'
    assert api.seen[3]["body"] == PROPOSE
    assert KEY not in json.dumps(answer)
    assert "idempotency_key" in tools["propose_action"].description


def test_a_gateway_error_on_a_proposal_is_an_unknown_outcome_too(api: Api) -> None:
    bad: Reply = (504, b"gateway")
    error = json.loads(api.tools(bad, bad, bad)["propose_action"].invoke(PROPOSE))["error"]
    assert (error["status"], error["outcome_unknown"]) == (504, True)
    assert error["idempotency_key"] == api.seen[-1]["headers"]["idempotency-key"].strip('"')
    # a problem the API itself answered is a refusal: no unknown outcome, and no key to give
    refusal = json.loads(
        api.tools(problem(400, "validation_failed"))["propose_action"].invoke(PROPOSE)
    )["error"]
    assert "outcome_unknown" not in refusal and "idempotency_key" not in refusal


def test_the_readme_says_it_is_not_tested_inside_langchain_and_holds_no_key() -> None:
    md = (Path(__file__).parent / "README.md").read_text()
    assert md.split("\n")[2].startswith("Not tested inside a LangChain agent.")
    for name in ("propose_action", "check_budget", "get_receipt"):
        assert name in md
    assert not re.search(r"lr_(test|live)_[A-Za-z0-9_-]{8,}", md)
    for claim in ("official LangChain integration", "certified", "supports every"):
        assert all("not" in s for s in re.split(r"(?<=[.!?])\s+", md) if claim in s), claim


def unknown_then(api: Api, *then: Reply) -> tuple[Any, str]:
    """A proposal that got no answer (three attempts), and the key the model was handed."""
    tools = api.tools(None, None, None, *then)
    error = json.loads(tools["propose_action"].invoke(PROPOSE))["error"]
    return tools["propose_action"], error["idempotency_key"]


def test_a_repeat_with_the_key_sends_the_stored_body_even_if_the_model_changed_expires_at(
    api: Api,
) -> None:
    propose, key = unknown_then(api, (201, {"action_id": ID}))
    later = {**PROPOSE, "expires_at": "2026-12-12T10:00:00Z", "idempotency_key": key}
    assert json.loads(propose.invoke(later)) == {"action_id": ID}
    assert api.seen[3]["body"] == PROPOSE  # not a 409 idempotency_key_mismatch
    assert api.seen[3]["headers"]["idempotency-key"] == f'"{key}"'


def test_a_repeat_without_the_key_reuses_it_so_it_is_not_a_second_proposal(api: Api) -> None:
    propose, key = unknown_then(api, (201, {"action_id": ID}))
    again = {**PROPOSE, "expires_at": "2026-12-12T10:00:00Z"}  # the model forgot the key
    propose.invoke(again)
    assert api.seen[3]["headers"]["idempotency-key"] == f'"{key}"'
    assert api.seen[3]["body"] == PROPOSE


def test_a_different_proposal_is_not_tied_to_the_unknown_one_and_an_answer_clears_it(
    api: Api,
) -> None:
    propose, key = unknown_then(api, (201, {"action_id": ID}), (201, {"action_id": ID}))
    other = {**PROPOSE, "payload": {**PROPOSE["payload"], "summary": "another"}}
    propose.invoke(other)
    assert api.seen[3]["headers"]["idempotency-key"] != f'"{key}"'
    api.replies.append((201, {"action_id": ID}))
    propose.invoke(PROPOSE)  # still the unknown one: the key comes back
    assert api.seen[4]["headers"]["idempotency-key"] == f'"{key}"'
    api.replies.append((201, {"action_id": ID}))
    propose.invoke(PROPOSE)  # it was answered: this is a new proposal now
    assert api.seen[5]["headers"]["idempotency-key"] != f'"{key}"'


def test_the_description_says_what_to_do_on_a_key_mismatch(api: Api) -> None:
    description = api.tools()["propose_action"].description
    assert "idempotency_key_mismatch" in description and "ask a person" in description


def test_the_key_of_an_unknown_proposal_never_brings_its_answer_to_another_one(api: Api) -> None:
    propose, key = unknown_then(api, (201, {"action_id": ID, "policy": {"decision": "ALLOW"}}))
    sent = len(api.seen)
    others = [
        {**PROPOSE, "payload": {**PROPOSE["payload"], "method": "DELETE"}},
        {**PROPOSE, "payload": {**PROPOSE["payload"], "url": "https://api.example.com/v1/all"}},
        {**PROPOSE, "estimate": {"amount_micros": "0", "currency": "USD"}},
        {**PROPOSE, "type": "custom.delete_all"},
    ]
    for other in others:
        error = json.loads(propose.invoke({**other, "idempotency_key": key}))["error"]
        assert (error["code"], error["status"]) == ("idempotency_key_mismatch", 409)
        assert error["retryable"] is False and "outcome_unknown" not in error
        assert "Nothing was sent" in error["detail"]
    assert len(api.seen) == sent
    # the unknown one is still there: its own repeat settles it, and only it
    assert json.loads(propose.invoke({**PROPOSE, "idempotency_key": key}))["action_id"] == ID
    assert api.seen[sent]["body"] == PROPOSE


@pytest.mark.parametrize("status", [400, 401, 403, 429])
def test_a_refusal_that_says_nothing_of_the_unknown_proposal_does_not_settle_it(
    api: Api, status: int
) -> None:
    propose, key = unknown_then(api, problem(status, "some_code"), (201, {"action_id": ID}))
    assert json.loads(propose.invoke(PROPOSE))["error"]["status"] == status
    sent = len(api.seen)
    other = {**PROPOSE, "type": "custom.other", "idempotency_key": key}
    assert json.loads(propose.invoke(other))["error"]["code"] == "idempotency_key_mismatch"
    assert len(api.seen) == sent
    # the same proposal still goes out under the same key, so it is never a second one
    assert json.loads(propose.invoke(PROPOSE))["action_id"] == ID
    assert api.seen[-1]["headers"]["idempotency-key"] == f'"{key}"'


def test_the_same_content_written_another_way_is_the_same_proposal(api: Api) -> None:
    first = {**PROPOSE, "payload": {"n": 1, "t": "\u00e9"}}
    propose = api.tools(None, None, None, (201, {"action_id": ID}))["propose_action"]
    key = json.loads(propose.invoke(first))["error"]["idempotency_key"]
    again = {**PROPOSE, "payload": {"t": "e\u0301", "n": 1.0}, "idempotency_key": key}
    assert json.loads(propose.invoke(again))["action_id"] == ID
    assert api.seen[-1]["body"]["payload"] == {"n": 1, "t": "\u00e9"}


def test_a_422_says_there_is_no_such_action_so_a_new_time_is_a_new_proposal(api: Api) -> None:
    # the unknown one never arrived and has expired since: it must not come back for ever
    propose, key = unknown_then(api, problem(422, "invalid_expiry"), (201, {"action_id": ID}))
    later = {**PROPOSE, "expires_at": "2027-12-12T10:00:00Z"}
    assert json.loads(propose.invoke(later))["error"]["code"] == "invalid_expiry"
    assert json.loads(propose.invoke(later))["action_id"] == ID
    assert api.seen[-1]["body"] == later
    assert api.seen[-1]["headers"]["idempotency-key"] != f'"{key}"'


def test_a_body_the_api_refuses_can_be_corrected(api: Api) -> None:
    tools = api.tools(None, None, None, problem(400, "validation_failed"), (201, {"action_id": ID}))
    propose = tools["propose_action"]
    propose.invoke({**PROPOSE, "expires_at": "2027-01-01"})
    assert json.loads(propose.invoke(PROPOSE))["error"]["code"] == "validation_failed"
    assert json.loads(propose.invoke(PROPOSE))["action_id"] == ID  # not the bad body for ever
    assert api.seen[-1]["body"] == PROPOSE
