"""What the Python examples tell a person while the action waits for approval."""

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import subprocess
import sys
import threading
import urllib.request

import pytest
from levyrail import Client

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "examples"))
from python_workflow import APPROVAL_WAIT_SECONDS, finish, wait_hint  # noqa: E402

ID = "01a2a37d-393d-7fd1-b564-da73982c6658"
HASH = "sha256:" + "ab" * 32


def test_the_real_api_gets_the_dashboard_link_and_the_wait():
    out = wait_hint("https://api.levyrail.com/", ID, HASH)
    assert f"https://app.levyrail.com/actions/{ID}" in out
    assert "keep this window open" in out
    assert f"waits {APPROVAL_WAIT_SECONDS // 60} minutes" in out
    assert "curl" not in out


def test_any_other_base_url_gets_the_approval_call_and_never_a_key():
    out = wait_hint("http://127.0.0.1:4010/", ID, HASH)
    assert "app.levyrail.com" not in out  # the dashboard does not know this action
    assert f"curl -sS -X POST http://127.0.0.1:4010/v1/approvals/{ID}/decision" in out
    assert "$LEVYRAIL_HUMAN_KEY" in out
    assert HASH in out
    assert "lr_" not in out  # no key is printed
    assert "keep this window open" in out


@pytest.fixture
def mock():
    server = subprocess.Popen(
        ["node_modules/.bin/tsx", "tests/contract/mock/cli.ts"],
        cwd=ROOT,
        text=True,
        stdout=subprocess.PIPE,
    )
    try:
        url = server.stdout.readline().strip().removeprefix("listening ")
        agent = server.stdout.readline().strip().removeprefix("agent key ")
        human = server.stdout.readline().strip().removeprefix("human key ")
        yield url, agent, human
    finally:
        server.terminate()
        server.wait(timeout=10)


def test_the_real_script_path_prints_the_call_that_approves_it(mock, monkeypatch, capsys):
    url, agent_key, human_key = mock
    monkeypatch.setenv("LEVYRAIL_BASE_URL", url)
    client = Client(api_key=agent_key, base_url=url)
    proposal = client.actions.propose(
        {
            "type": "custom.debut_demo",
            "payload": {"summary": "hint test"},
            "estimate": {"amount_micros": "0", "currency": "USD"},
            "expires_at": (datetime.now(timezone.utc) + timedelta(minutes=20)).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            ),
        }
    )
    assert proposal["policy"]["decision"] == "REQUIRE_APPROVAL"

    # a person runs the printed call from a second terminal: here, the same call from the test
    def approve():
        body = json.dumps(
            {"decision": "approve", "snapshot_hash": proposal["snapshot_hash"]}
        ).encode()
        request = urllib.request.Request(
            f"{url}/v1/approvals/{proposal['action_id']}/decision",
            data=body,
            method="POST",
            headers={
                "Authorization": f"Bearer {human_key}",
                "Content-Type": "application/json",
            },
        )
        with urllib.request.urlopen(request) as response:
            assert response.status == 201

    timer = threading.Timer(1.0, approve)
    timer.start()
    finish(client, [proposal])
    timer.join()
    out = capsys.readouterr().out
    assert f"/v1/approvals/{proposal['action_id']}/decision" in out
    assert human_key not in out and agent_key not in out
    assert out.strip().splitlines()[-1] == f"SUCCEEDED · action {proposal['action_id']}"
