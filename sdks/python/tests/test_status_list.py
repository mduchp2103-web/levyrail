"""The two read-only function-calling tools, ``get_action`` and ``list_actions``: the same inputs
and answers as the MCP server (docs/integrations/function-calling.md,
docs/integrations/mcp-server.md)."""

from __future__ import annotations

import json
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest

from conftest import ID, KEY, Fake, problem, reply
from levyrail import Client, tools


def client(fake: Fake, *replies: Any) -> Client:
    fake.script(*replies)
    return Client(api_key=KEY, base_url=fake.url, max_retries=0)


def first_line(r: tools.ToolResult) -> Any:
    return json.loads(r.content.split("\n")[0])


STATUS = {"action_id": ID, "status": {"authorization": "PENDING"}, "x": 0.5}
PAGE = {"data": [STATUS], "next_cursor": "MjU"}


def test_get_action_reads_one_action_and_passes_the_answer_through(fake: Fake) -> None:
    c = client(fake, reply(200, STATUS))
    r = tools.run_tool(c, "get_action", {"action_id": ID})
    assert not r.is_error
    assert first_line(r) == STATUS
    assert "\n" not in r.content  # a read adds no note
    assert [(s.method, s.path) for s in fake.seen] == [("GET", f"/v1/actions/{ID}")]


def test_list_actions_sends_the_filters_as_the_query_and_reads_one_page(fake: Fake) -> None:
    c = client(fake, reply(200, PAGE))
    args = {"execution_status": "UNKNOWN", "type": "http.request", "limit": 1, "cursor": "MjU"}
    r = tools.run_tool(c, "list_actions", {"approval_status": "PENDING", **args})
    assert first_line(r) == PAGE
    assert len(fake.seen) == 1  # one page: the next cursor is the model's to pass back
    url = urlsplit(fake.seen[0].path)
    assert (fake.seen[0].method, url.path) == ("GET", "/v1/actions")
    sent = {k: [str(v)] for k, v in args.items()}
    assert parse_qs(url.query) == {"authorization_status": ["PENDING"], **sent}


def test_list_actions_with_no_filter_sends_no_query(fake: Fake) -> None:
    c = client(fake, reply(200, {"data": [], "next_cursor": None}))
    assert first_line(tools.run_tool(c, "list_actions", {})) == {"data": [], "next_cursor": None}
    assert fake.seen[0].path == "/v1/actions"


@pytest.mark.parametrize(
    ("name", "args"),
    [
        ("get_action", {}),
        ("get_action", {"action_id": "../x"}),
        ("get_action", {"action_id": ID, "org_id": ID}),
        ("list_actions", {"approval_status": "pending"}),
        # the API's name is not a field of the tool: no tool field may name auth
        ("list_actions", {"authorization_status": "PENDING"}),
        ("list_actions", {"execution_status": "DONE"}),
        ("list_actions", {"verification_status": "PASSED"}),
        ("list_actions", {"execution_mode": "hosted"}),
        ("list_actions", {"type": "HTTP.request"}),
        ("list_actions", {"limit": 0}),
        ("list_actions", {"limit": 101}),
        ("list_actions", {"limit": 2.5}),
        ("list_actions", {"limit": 2.0}),
        ("list_actions", {"limit": True}),
        ("list_actions", {"limit": "5"}),
        ("list_actions", {"cursor": "a/b"}),
        ("list_actions", {"org_id": ID}),
    ],
)
def test_a_bad_input_is_refused_before_any_request(
    fake: Fake, name: str, args: dict[str, Any]
) -> None:
    r = tools.run_tool(client(fake), name, args)
    assert r.is_error
    assert first_line(r)["code"] == "invalid_arguments"
    assert fake.seen == []


@pytest.mark.parametrize(
    ("name", "args"), [("get_action", {"action_id": ID}), ("list_actions", {})]
)
def test_a_key_without_actions_read_gets_the_apis_403_redacted(
    fake: Fake, name: str, args: dict[str, Any]
) -> None:
    refusal = problem(403, "forbidden_scope", False, detail=f"requires scope actions:read ({KEY})")
    r = tools.run_tool(client(fake, refusal), name, args)
    assert r.is_error
    err = first_line(r)
    assert (err["code"], err["status"], err["retryable"]) == ("forbidden_scope", 403, False)
    assert KEY not in r.content


def test_another_keys_action_is_the_apis_404(fake: Fake) -> None:
    r = tools.run_tool(
        client(fake, problem(404, "not_found", False)), "get_action", {"action_id": ID}
    )
    assert (first_line(r)["code"], first_line(r)["status"]) == ("not_found", 404)
