"""`finish` of the Python examples: the base URL default, when the approval hint is printed, and Ctrl+C."""

from pathlib import Path
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "examples"))
import python_workflow  # noqa: E402
from python_workflow import PRODUCTION, client_from_env, finish  # noqa: E402

ID = "01a2a37d-393d-7fd1-b564-da73982c6658"
HASH = "ab" * 32  # a snapshot hash as the API gives it: 64 lower-case hex characters


class _Actions:
    def __init__(self, interrupt=False, interrupt_report=False):
        self.interrupt = interrupt
        self.interrupt_report = interrupt_report

    def get(self, action_id):
        if self.interrupt:
            raise KeyboardInterrupt
        return {"snapshot_hash": HASH, "status": {"authorization": "AUTHORIZED"}}

    def issue_execution_token(self, action_id):
        return {"snapshot_hash": HASH, "execution_token": "token-for-the-test"}

    def report_result(self, action_id, body):
        if self.interrupt_report:
            raise KeyboardInterrupt
        return {}

    def receipt(self, action_id):
        return {"execution": {"status": "SUCCEEDED"}}


class _Client:
    def __init__(self, interrupt=False, interrupt_report=False):
        self.actions = _Actions(interrupt, interrupt_report)


def _proposal(decision):
    return {"action_id": ID, "snapshot_hash": HASH, "policy": {"decision": decision}}


def test_the_default_base_url_is_the_production_constant(monkeypatch):
    monkeypatch.setenv("LEVYRAIL_API_KEY", "key-for-the-test")
    monkeypatch.delenv("LEVYRAIL_BASE_URL", raising=False)
    monkeypatch.setattr(python_workflow, "PRODUCTION", "https://production.invalid")
    seen = {}
    monkeypatch.setattr(python_workflow, "Client", lambda **kwargs: seen.update(kwargs))
    client_from_env()
    assert seen["base_url"] == "https://production.invalid"
    assert PRODUCTION == "https://api.levyrail.com"


def test_no_approval_hint_when_the_policy_allows_the_action(monkeypatch, capsys):
    monkeypatch.setenv("LEVYRAIL_BASE_URL", "http://127.0.0.1:4010")
    finish(_Client(), [_proposal("ALLOW")])
    out = capsys.readouterr().out
    assert "curl" not in out and "keep this window open" not in out
    assert out.strip() == f"SUCCEEDED · action {ID}"


def test_no_approval_hint_when_the_policy_denies_the_action(monkeypatch, capsys):
    monkeypatch.setenv("LEVYRAIL_BASE_URL", "http://127.0.0.1:4010")
    with pytest.raises(RuntimeError, match="denied"):
        finish(_Client(), [_proposal("DENY")])
    assert capsys.readouterr().out == ""


def test_the_approval_hint_is_printed_when_the_policy_asks_for_approval(monkeypatch, capsys):
    monkeypatch.setenv("LEVYRAIL_BASE_URL", "http://127.0.0.1:4010")
    finish(_Client(), [_proposal("REQUIRE_APPROVAL")])
    out = capsys.readouterr().out
    assert f"/v1/approvals/{ID}/decision" in out and HASH in out


def test_ctrl_c_while_waiting_stops_quietly_and_says_the_action_stays_pending(monkeypatch, capsys):
    monkeypatch.setenv("LEVYRAIL_BASE_URL", "http://127.0.0.1:4010")
    with pytest.raises(SystemExit) as stopped:
        finish(_Client(interrupt=True), [_proposal("REQUIRE_APPROVAL")])
    assert stopped.value.code == 130
    out = capsys.readouterr().out
    assert f"Stopped. The action {ID} stays pending" in out
    assert "Traceback" not in out


def test_ctrl_c_after_authorization_does_not_claim_the_action_is_pending(monkeypatch, capsys):
    monkeypatch.setenv("LEVYRAIL_BASE_URL", "http://127.0.0.1:4010")
    with pytest.raises(SystemExit) as stopped:
        finish(_Client(interrupt_report=True), [_proposal("ALLOW")])
    assert stopped.value.code == 130
    out = capsys.readouterr().out
    assert "stays pending" not in out and "nothing was executed" not in out
    assert f"Stopped after action {ID} was authorized" in out and "not known" in out
