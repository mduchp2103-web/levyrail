"""The function-calling tools: the same six tools as the MCP server, strict inputs, the same
answers (docs/integrations/function-calling.md, docs/integrations/mcp-server.md)."""

from __future__ import annotations

import json
from typing import Any

import pytest

from conftest import ID, KEY, Fake, problem, reply
from levyrail import Client, tools

ARGS: dict[str, Any] = {
    "type": "http.request",
    "payload": {"method": "POST", "url": "https://api.example.com/v1/orders", "summary": "Order"},
    "estimate": {"amount_micros": "250000", "currency": "USD"},
    "expires_at": "2099-01-01T00:00:00Z",
}


def client(fake: Fake, *replies: Any) -> Client:
    fake.script(*replies)
    return Client(api_key=KEY, base_url=fake.url, max_retries=0)


def propose_reply(decision: str) -> Any:
    return reply(
        201, {"action_id": ID, "snapshot_hash": "a" * 64, "policy": {"decision": decision}}
    )


def first_line(r: tools.ToolResult) -> Any:
    return json.loads(r.content.split("\n")[0])


def test_there_are_seven_tools_and_no_tenant_key_or_token_field() -> None:
    names = [t["name"] for t in tools.definitions()]
    assert names == [
        "propose_action",
        "check_budget",
        "get_receipt",
        "get_action",
        "list_actions",
        "report_result",
        "undo_action",
    ]
    fields = [f for t in tools.definitions() for f in t["input_schema"]["properties"]]
    assert "idempotency_key" in fields
    for f in fields:
        assert not any(
            w in f for w in ("org", "client", "agent", "tenant", "key_", "token", "auth")
        )
    for t in tools.definitions():
        assert t["input_schema"]["additionalProperties"] is False


def test_the_shapes_of_each_api_and_a_copy_each_time() -> None:
    d = tools.definitions()
    assert tools.anthropic_tools() == d
    assert [t["function"]["parameters"] for t in tools.openai_tools()] == [
        t["input_schema"] for t in d
    ]
    assert all(t["type"] == "function" for t in tools.openai_tools())
    flat = tools.openai_responses_tools()
    assert [(t["name"], t["parameters"]) for t in flat] == [
        (t["name"], t["input_schema"]) for t in d
    ]
    d[0]["input_schema"]["properties"].clear()  # a caller's change does not reach the next call
    assert tools.definitions()[0]["input_schema"]["properties"]


@pytest.mark.parametrize(
    ("decision", "words"),
    [
        ("ALLOW", "Nothing has been executed"),
        ("REQUIRE_APPROVAL", "a person must still decide"),
        ("DENY", "do not do this action"),
        ("MAYBE", "treat as not allowed"),
    ],
)
def test_a_proposal_is_sent_with_a_key_and_is_never_called_permission(
    fake: Fake, decision: str, words: str
) -> None:
    c = client(fake, propose_reply(decision))
    r = tools.run_tool(c, "propose_action", ARGS)
    assert not r.is_error
    assert first_line(r)["policy"]["decision"] == decision
    assert r.content.split("\n")[1].startswith("A proposal is not permission.")
    assert words in r.content
    [seen] = fake.seen
    assert (seen.method, seen.path) == ("POST", "/v1/actions")
    assert seen.headers["Idempotency-Key"].startswith('"')
    assert json.loads(seen.body) == ARGS  # amounts stay strings, nothing is added


def test_a_reply_that_is_not_a_proposal_answer_is_still_the_answer(fake: Fake) -> None:
    r = tools.run_tool(client(fake, reply(201, {"x": 1})), "propose_action", ARGS)
    assert not r.is_error
    assert "treat as not allowed" in r.content


def test_the_arguments_may_be_the_json_text_the_model_wrote(fake: Fake) -> None:
    c = client(fake, propose_reply("ALLOW"))
    assert not tools.run_tool(c, "propose_action", json.dumps(ARGS)).is_error


@pytest.mark.parametrize(
    "bad",
    [
        {**ARGS, "org_id": "x"},
        {**ARGS, "estimate": {"amount_micros": 250000, "currency": "USD"}},
        {**ARGS, "estimate": {"amount_micros": "250000.5", "currency": "USD"}},
        {**ARGS, "estimate": {"amount_micros": "250000", "currency": "usd"}},
        {**ARGS, "estimate": {"amount_micros": "250000", "currency": "USD", "x": 1}},
        {**ARGS, "execution_mode": "other"},
        {**ARGS, "idempotency_key": ""},
        {**ARGS, "idempotency_key": "a\nb"},
        {**ARGS, "payload": "text"},
        {**ARGS, "type": None},
        {k: v for k, v in ARGS.items() if k != "estimate"},
        "[]",
        "not json",
    ],
)
def test_an_input_that_does_not_match_is_refused_and_nothing_is_sent(fake: Fake, bad: Any) -> None:
    r = tools.run_tool(client(fake), "propose_action", bad)
    assert r.is_error
    assert first_line(r)["code"] == "invalid_arguments"
    assert fake.seen == []


def test_the_refusal_names_fields_and_never_a_value(fake: Fake) -> None:
    secret = "lr_live_" + "z" * 20
    r = tools.run_tool(client(fake), "propose_action", {**ARGS, secret: secret})
    assert r.is_error
    assert secret not in r.content.replace(
        secret[:64], ""
    )  # the field name is cut, not echoed whole
    r2 = tools.run_tool(
        client(fake),
        "propose_action",
        {**ARGS, "estimate": {"amount_micros": secret, "currency": "USD"}},
    )
    assert secret not in r2.content


def test_an_unknown_outcome_hands_back_the_key_and_a_repeat_uses_it(fake: Fake) -> None:
    c = client(fake, "drop", propose_reply("ALLOW"))
    first = tools.run_tool(c, "propose_action", ARGS)
    assert first.is_error
    err = first_line(first)
    assert err["code"] in ("network_error", "timeout")
    assert err["outcome_unknown"] is True
    assert "Do not make a new proposal with a new key" in first.content
    key = err["idempotency_key"]
    assert key
    second = tools.run_tool(c, "propose_action", {**ARGS, "idempotency_key": key})
    assert not second.is_error
    assert fake.seen[1].headers["Idempotency-Key"] == fake.seen[0].headers["Idempotency-Key"]
    assert json.loads(fake.seen[1].body) == ARGS  # the key is a header, not a body field


def test_a_problem_of_the_api_is_given_as_it_is_with_no_resend_note(fake: Fake) -> None:
    c = client(
        fake,
        problem(
            400,
            "validation_failed",
            False,
            errors=[{"path": "$.type", "message": "unknown type"}],
        ),
    )
    r = tools.run_tool(c, "propose_action", ARGS)
    assert r.is_error
    err = first_line(r)
    assert (err["code"], err["status"], err["retryable"]) == ("validation_failed", 400, False)
    assert err["outcome_unknown"] is False
    assert err["errors"] == [{"path": "$.type", "message": "unknown type"}]
    assert "\n" not in r.content


def test_retry_after_is_kept(fake: Fake) -> None:
    c = client(
        fake,
        (
            429,
            b'{"code":"rate_limited","retryable":true}',
            {"Content-Type": "application/problem+json", "Retry-After": "7"},
        ),
    )
    err = first_line(tools.run_tool(c, "check_budget", {}))
    assert err["code"] == "rate_limited"
    assert err["retry_after_seconds"] == 7


def test_a_problem_keeps_its_scope_limit_and_held(fake: Fake) -> None:
    """api-spec 4.6 and 4.14: the agent sees which limit or switch refused it; held is a string."""
    problem = {"Content-Type": "application/problem+json"}
    c = client(
        fake,
        (
            409,
            b'{"code":"wallet_limit_exceeded","retryable":false,'
            b'"limit":"per_day","held":"100000000000000000001"}',
            problem,
        ),
        (403, b'{"code":"kill_switch_active","retryable":false,"scope":"org"}', problem),
    )
    wallet = first_line(tools.run_tool(c, "check_budget", {}))
    assert (wallet["limit"], wallet["held"], "scope" in wallet) == (
        "per_day",
        "100000000000000000001",
        False,
    )
    switch = first_line(tools.run_tool(c, "check_budget", {}))
    assert (switch["scope"], "limit" in switch, "held" in switch) == ("org", False, False)


def test_check_budget_with_and_without_a_currency(fake: Fake) -> None:
    c = client(fake, reply(200, {"ok": 1}), reply(200, {"ok": 2}))
    assert first_line(tools.run_tool(c, "check_budget", None)) == {"ok": 1}
    assert first_line(tools.run_tool(c, "check_budget", {"currency": "EUR"})) == {"ok": 2}
    assert [s.path for s in fake.seen] == ["/v1/budget", "/v1/budget?currency=EUR"]
    assert tools.run_tool(c, "check_budget", {"currency": "eur"}).is_error
    assert tools.run_tool(c, "check_budget", {"org": "x"}).is_error


def test_get_receipt_reads_one_action_and_refuses_a_bad_id(fake: Fake) -> None:
    c = client(fake, reply(200, {"action_id": ID}))
    r = tools.run_tool(c, "get_receipt", {"action_id": ID.upper()})
    assert first_line(r) == {"action_id": ID}
    assert "\n" not in r.content  # a read adds no note
    assert fake.seen[0].path == f"/v1/actions/{ID.upper()}/receipt"
    assert tools.run_tool(c, "get_receipt", {"action_id": "../x"}).is_error
    assert tools.run_tool(c, "get_receipt", {}).is_error
    assert len(fake.seen) == 1


def test_an_unknown_tool_is_refused(fake: Fake) -> None:
    r = tools.run_tool(client(fake), "approve_action", {"action_id": ID})
    assert r.is_error
    assert first_line(r)["code"] == "unknown_tool"
    assert fake.seen == []


def test_the_key_is_taken_out_of_every_text_in_every_form(fake: Fake) -> None:
    key = "lr_test_a/b~c " + "Q" * 8
    echo = {"echo": key, "pointer": "lr_test_a~1b~0c Q", "enc": "lr_test_a%2Fb~c%20" + "Q" * 8}
    c = client(fake, reply(200, echo))
    r = tools.run_tool(c, "check_budget", {}, api_key=key)
    assert key not in r.content
    assert "a/b" not in r.content
    assert "%2Fb" not in r.content
    assert r.content.count("[redacted]") == 2


def test_something_unexpected_after_the_send_is_unknown_for_a_create(
    fake: Fake, monkeypatch: pytest.MonkeyPatch
) -> None:
    c = client(fake)

    def boom(*_a: object, **_k: object) -> None:
        raise RuntimeError("boom")

    monkeypatch.setattr(c.actions, "propose", boom)
    r = tools.run_tool(c, "propose_action", ARGS)
    err = first_line(r)
    assert (err["code"], err["outcome_unknown"]) == ("unknown_error", True)
    monkeypatch.setattr(c.budget, "get", boom)
    assert first_line(tools.run_tool(c, "check_budget", {}))["outcome_unknown"] is False


def test_a_value_the_sdk_refuses_is_invalid_request(
    fake: Fake, monkeypatch: pytest.MonkeyPatch
) -> None:
    c = client(fake)

    def refuse(*_a: object, **_k: object) -> None:
        raise ValueError("no")

    monkeypatch.setattr(c.actions, "receipt", refuse)
    err = first_line(tools.run_tool(c, "get_receipt", {"action_id": ID}))
    assert (err["code"], err["attempts"]) == ("invalid_request", 0)


@pytest.mark.parametrize(
    ("detail", "told"),
    [("invalid_title", True), ("requires scope actions:read", False), ("a" * 65, False)],
)
def test_a_refused_payload_names_the_code_of_its_field_and_no_sentence(
    fake: Fake, detail: str, told: bool
) -> None:
    c = client(fake, problem(422, "invalid_payload", False, detail=detail))
    err = first_line(tools.run_tool(c, "propose_action", ARGS))
    assert err["code"] == "invalid_payload"
    assert err.get("detail") == (detail if told else None)


@pytest.mark.parametrize("kind", ["deep", "inf"])
def test_a_payload_that_cannot_be_json_is_invalid_request_and_nothing_is_sent(
    fake: Fake, kind: str
) -> None:
    bad: Any = float("inf")
    if kind == "deep":
        for _ in range(100_000):
            bad = [bad]
    args = {**ARGS, "payload": {**ARGS["payload"], "n": bad}}
    err = first_line(tools.run_tool(client(fake), "propose_action", args))
    assert (err["code"], err["attempts"]) == ("invalid_request", 0)
    assert fake.seen == []


def test_a_reply_with_a_fractional_number_is_still_the_answer(fake: Fake) -> None:
    # the transport reads numbers as Decimal: the action exists, so this must not raise
    body = {"action_id": ID, "policy": {"decision": "ALLOW"}, "r": 0.5, "big": 1e30}
    r = tools.run_tool(client(fake, reply(201, body)), "propose_action", ARGS)
    assert not r.is_error
    assert first_line(r)["r"] == 0.5
    b = tools.run_tool(client(fake, reply(200, {"x": 1.5})), "check_budget", {})
    assert first_line(b) == {"x": 1.5}
    g = tools.run_tool(client(fake, reply(200, {"x": 2.25})), "get_receipt", {"action_id": ID})
    assert first_line(g) == {"x": 2.25}


def test_the_answer_is_written_as_the_mcp_server_writes_it(fake: Fake) -> None:
    r = tools.run_tool(client(fake, reply(200, {"name": "é"})), "check_budget", {})
    assert r.content == '{"name":"é"}'  # JSON.stringify: no escape, no spaces


def test_json_text_nested_past_what_python_reads_is_refused(fake: Fake) -> None:
    r = tools.run_tool(client(fake), "propose_action", "[" * 100_000)
    assert first_line(r)["code"] == "invalid_arguments"
    assert fake.seen == []


def test_a_proto_key_in_the_payload_is_refused_as_the_mcp_server_does(fake: Fake) -> None:
    bad = {**ARGS, "payload": json.loads('{"__proto__": {"x": 1}}')}
    r = tools.run_tool(client(fake), "propose_action", bad)
    assert first_line(r)["code"] == "invalid_arguments"
    assert fake.seen == []


def test_a_key_that_is_not_a_string_is_refused(fake: Fake) -> None:
    r = tools.run_tool(client(fake), "propose_action", {**ARGS, "payload": {1: "a", "1": "b"}})
    assert first_line(r)["code"] == "invalid_arguments"
    assert fake.seen == []


def test_the_check_is_listed_first_where_the_api_serves_it() -> None:
    names = [t["name"] for t in tools.definitions(verify=True)]
    assert names[:3] == ["verify", "get_verification", "propose_action"]
    assert names[2:] == [t["name"] for t in tools.definitions()]
