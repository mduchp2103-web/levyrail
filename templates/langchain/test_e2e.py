"""The sample workflow of docs/integrations/quickstart.md through the three tools, against the
strict mock of the API (tests/contract/mock, started with
``pnpm exec tsx tests/contract/mock/cli.ts``).
The tools propose and read; a person's key approves and the agent's own code does the work, as the
template says. Skipped when node or pnpm is missing, never in CI."""

from __future__ import annotations

import contextlib
import json
import os
import shutil
import signal
import subprocess
import tempfile
import threading
from collections.abc import Iterator
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest
from levyrail import Client
from levyrail_tools import levyrail_tools

ROOT = Path(__file__).resolve().parents[2]


def mock_key(kind: str, n: int) -> str:
    """A key the mock takes (``mockKey`` of tests/contract/mock/server.ts): one principal each."""
    return f"lr_test_{kind}{n:03d}_{'k' * 42}A"


def start_mock() -> tuple[subprocess.Popen[str], str]:
    # stderr to a file: a pipe nobody reads could stop the mock
    log = tempfile.TemporaryFile("w+")  # noqa: SIM115 (open as long as the mock runs)
    proc = subprocess.Popen(
        ["pnpm", "exec", "tsx", "tests/contract/mock/cli.ts"],
        cwd=ROOT,
        stdout=subprocess.PIPE,
        stderr=log,
        text=True,
        start_new_session=True,
    )
    assert proc.stdout is not None
    out = proc.stdout
    first: list[str] = []
    reader = threading.Thread(target=lambda: first.append(out.readline()), daemon=True)
    reader.start()
    reader.join(60)
    if first and first[0].startswith("listening "):
        log.close()
        return proc, first[0].split()[1]
    with contextlib.suppress(ProcessLookupError):
        os.killpg(proc.pid, signal.SIGTERM)
    log.seek(0)
    pytest.fail(f"the mock did not start: {log.read()[-500:]}")


@pytest.fixture(scope="module")
def mock() -> Iterator[str]:
    if shutil.which("pnpm") is None or shutil.which("node") is None:
        if os.environ.get("CI"):
            pytest.fail("node and pnpm are needed: the end-to-end tests are never skipped in CI")
        pytest.skip("node and pnpm are needed to start the mock API")
    proc, url = start_mock()
    try:
        yield url
    finally:
        os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(10)
        if proc.stdout is not None:
            proc.stdout.close()


def test_the_sample_workflow_with_the_tools(mock: str) -> None:
    agent = Client(api_key=mock_key("agent", 1), base_url=mock)
    human = Client(api_key=mock_key("human", 1), base_url=mock)
    tools: dict[str, Any] = {t.name: t for t in levyrail_tools(agent)}
    expires = (datetime.now(timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    proposal = {
        "type": "http.request",
        "payload": {"method": "POST", "url": "https://api.example.com/v1/orders", "summary": "x"},
        "estimate": {"amount_micros": "250000", "currency": "USD"},
        "expires_at": expires,
    }
    proposed = json.loads(tools["propose_action"].invoke(proposal))
    assert proposed["policy"]["decision"] == "REQUIRE_APPROVAL"  # the model must wait for a person
    action_id = proposed["action_id"]
    # the tools cannot approve: a person does, with their own key
    human.actions.decide(
        action_id, {"decision": "approve", "snapshot_hash": proposed["snapshot_hash"]}
    )
    token = agent.actions.issue_execution_token(action_id)  # the agent's own code, not a tool
    agent.actions.report_result(
        action_id,
        {
            "execution_token": token["execution_token"],
            "outcome": "succeeded",
            "cost": {"state": "unknown"},
        },
    )
    receipt = json.loads(tools["get_receipt"].invoke({"action_id": action_id}))
    assert receipt["schema"] == "levyrail.receipt.v1"
    assert receipt["evidence_level"] == "self_reported"  # the agent's word is not verification
    budget = json.loads(tools["check_budget"].invoke({"currency": "USD"}))
    assert isinstance(budget["held_micros"], str)  # money is a string of micro-units


def test_the_same_key_proposes_once(mock: str) -> None:
    agent = Client(api_key=mock_key("agent", 2), base_url=mock)
    propose = {t.name: t for t in levyrail_tools(agent)}["propose_action"]
    expires = (datetime.now(timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    body = {
        "type": "http.request",
        "payload": {"method": "POST", "url": "https://api.example.com/v1/orders", "summary": "y"},
        "estimate": {"amount_micros": "1", "currency": "USD"},
        "expires_at": expires,
        "idempotency_key": "tool-run-1",
    }
    first = json.loads(propose.invoke(body))
    again = json.loads(propose.invoke(body))  # what a model does after an unknown outcome
    assert again["action_id"] == first["action_id"]
    assert len(list(agent.actions.list_all({"limit": 50}))) == 1
