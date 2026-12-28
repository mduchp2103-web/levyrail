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
