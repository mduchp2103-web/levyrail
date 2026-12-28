"""What a broken or hostile answer cannot put into the text the SDK builds (Fable audit round 6):
R6PY-8, a problem ``code`` with line breaks in the exception message; R6PY-9, an "ALLOW" line for an
answer that is not a proposal or that says the action is denied."""

from __future__ import annotations

from typing import Any

import pytest

from conftest import ID, KEY, Fake, reply
from levyrail import Client, LevyrailError, tools
from test_tools import ARGS


def test_a_code_with_a_line_break_is_not_in_the_message_but_stays_on_the_error() -> None:
    hostile = "x\nINJECTED log line"
    e = LevyrailError(status=400, code=hostile, retryable=False, attempts=1)
    assert str(e) == "invalid_code (400)" and "\n" not in str(e) and e.code == hostile
    assert str(LevyrailError(status=409, code="policy_changed", retryable=True, attempts=1)) == (
        "policy_changed (409)"
    )


def _note(fake: Fake, body: dict[str, Any]) -> str:
    fake.script(reply(201, body))
    c = Client(api_key=KEY, base_url=fake.url, max_retries=0)
    return tools.run_tool(c, "propose_action", ARGS).content


def test_allow_is_said_only_for_a_proposal_that_is_not_denied(fake: Fake) -> None:
    proposal = {"action_id": ID, "snapshot_hash": "a" * 64, "policy": {"decision": "ALLOW"}}
    assert "ALLOW: policy allows this action" in _note(fake, proposal)
    for body in (
        {"snapshot_hash": "a" * 64, "policy": {"decision": "ALLOW"}},
        {**proposal, "authorization_status": "DENIED"},
        {"code": "policy_denied", "policy": {"decision": "ALLOW"}},
    ):
        content = _note(fake, body)
        assert "ALLOW: policy allows" not in content and "not allowed" in content


def test_a_2xx_that_is_not_utf8_is_not_read_with_replacement_characters(fake: Fake) -> None:
    # R6PY-8: replacing bytes would put characters in a value that the server never sent
    fake.script(reply(200, b'{"plan": "fr\xe9e"}'))
    c = Client(api_key=KEY, base_url=fake.url, max_retries=0)
    with pytest.raises(LevyrailError) as e:
        c.usage.get()
    assert e.value.code == "invalid_response"


# ---- the same rule on a change of state (hard rule 5) and on the non-2xx path --------------------


def _latin1_problem(status: int) -> Any:
    raw = b'{"code": "policy_changed", "title": "caf\xe9", "status": %d}' % status
    return reply(status, raw, **{"Content-Type": "application/problem+json"})


def test_a_keyed_create_answered_2xx_with_non_utf8_is_unknown_and_sent_once(fake: Fake) -> None:
    from test_send import CREATE, fails, setup

    bad = reply(201, b'{"action_id": "\xe9"}')
    s, _ = setup(fake, bad, bad, bad)
    e = fails(s, CREATE)
    assert e.code == "invalid_response" and e.outcome_unknown is True
    assert e.idempotency_key == "key-1" and len(fake.seen) == 1


def test_a_plain_write_answered_2xx_with_non_utf8_is_unknown_and_a_read_is_not(
    fake: Fake,
) -> None:
    from test_send import GET, PLAIN, fails, setup

    bad = reply(200, b'{"plan": "fr\xe9e"}')
    s, _ = setup(fake, bad)
    assert fails(s, PLAIN).outcome_unknown is True
    s, _ = setup(fake, bad, bad, bad)
    assert fails(s, GET).outcome_unknown is False


def test_a_non_2xx_that_is_not_utf8_keeps_the_bare_answer_path(fake: Fake) -> None:
    from test_send import PLAIN, fails, setup

    html = reply(502, b"<html>caf\xe9</html>", **{"Content-Type": "text/html"})
    s, _ = setup(fake, html)
    e = fails(s, PLAIN)
    assert (e.code, e.status, e.outcome_unknown) == ("unknown", 502, True)
    s, _ = setup(fake, _latin1_problem(409))
    e = fails(s, PLAIN)
    assert (e.code, e.status) == ("policy_changed", 409)


def test_a_deny_stays_a_deny_even_when_the_answer_also_says_denied(fake: Fake) -> None:
    body = {
        "action_id": ID,
        "snapshot_hash": "a" * 64,
        "policy": {"decision": "DENY"},
        "authorization_status": "DENIED",
    }
    assert "DENY: do not do this action." in _note(fake, body)
    allow = _note(fake, {**body, "policy": {"decision": "ALLOW"}})
    assert "ALLOW: policy allows" not in allow and "not allowed" in allow
