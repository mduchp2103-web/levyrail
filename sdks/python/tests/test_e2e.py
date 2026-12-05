"""The SDK against the strict mock of the public API (tests/contract/mock, started with
``pnpm exec tsx tests/contract/mock/cli.ts``): the sample workflow end to end over real HTTP, and
the retry rule (spec 1.8) against faults it injects (packages/sdk-ts/test/e2e.test.ts). Skipped
when node or pnpm is missing, never in CI."""

from __future__ import annotations

import contextlib
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import urllib.request
from collections.abc import Iterator
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest

from levyrail import Client, LevyrailError, LevyrailNetworkError, schemas

ROOT = Path(__file__).resolve().parents[3]


def mock_key(kind: str, n: int) -> str:
    """A key the mock takes (``mockKey`` of tests/contract/mock/server.ts): one principal each."""
    return f"lr_test_{kind}{n:03d}_{'k' * 42}A"


def unavailable(reason: str) -> None:
    if os.environ.get("CI"):
        pytest.fail(f"{reason}: the end-to-end tests are never skipped in CI")
    pytest.skip(reason)


def start_mock(command: list[str]) -> tuple[subprocess.Popen[str], str]:
    """Starts the mock and reads its URL; when it does not start, says why (its stderr)."""
    # stderr to a file, not a pipe: a pipe nobody reads would stop a talkative mock
    log = tempfile.TemporaryFile("w+")  # noqa: SIM115 (open as long as the mock runs)
    proc = subprocess.Popen(  # noqa: S603 (a fixed command)
        command,
        cwd=ROOT,
        stdout=subprocess.PIPE,
        stderr=log,
        text=True,
        start_new_session=True,
    )
    out = proc.stdout
    assert out is not None
    first: list[str] = []
    reader = threading.Thread(target=lambda: first.append(out.readline()), daemon=True)
    reader.start()
    reader.join(60)
    if first and first[0].startswith("listening "):
        log.close()  # the mock keeps its own copy of the descriptor
        return proc, first[0].split()[1]
    with contextlib.suppress(ProcessLookupError):
        os.killpg(proc.pid, signal.SIGTERM)
    proc.wait(10)
    out.close()
    log.seek(0)
    err = log.read().strip()[-2000:]
    log.close()
    raise RuntimeError(f"the mock API did not start (run pnpm install): {err}")


def mock_or_fail(command: list[str]) -> tuple[subprocess.Popen[str], str]:
    """A mock that does not start is a failure, not a skip: only a missing node or pnpm skips."""
    try:
        return start_mock(command)
    except RuntimeError as e:
        pytest.fail(str(e))


@pytest.fixture(scope="module")
def mock() -> Iterator[str]:
    if shutil.which("pnpm") is None or shutil.which("node") is None:
        unavailable("node and pnpm are needed to start the mock API")
    proc, url = mock_or_fail(["pnpm", "exec", "tsx", "tests/contract/mock/cli.ts"])
    try:
        yield url
    finally:
        os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(10)
        if proc.stdout is not None:
            proc.stdout.close()


def mock_control(url: str, path: str, body: object = None) -> Any:
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url + path, data=data, method="GET" if data is None else "POST")
    req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req) as res:
        raw = res.read()
    return json.loads(raw) if raw else None


SLEPT: list[float] = []


def client(url: str, key: str) -> Client:
    return Client(api_key=key, base_url=url, max_wait_ms=5_000, sleep=SLEPT.append)


def proposal(summary: str) -> schemas.ProposeGenericActionRequest:
    expires = datetime.now(timezone.utc) + timedelta(days=1)
    return {
        "type": "http.request",
        "payload": {
            "method": "POST",
            "url": "https://api.example.com/v1/orders",
            "summary": summary,
        },
        "estimate": {"amount_micros": "250000", "currency": "USD"},  # a string, never a number
        "expires_at": expires.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
    }


def test_the_sample_workflow_end_to_end(mock: str) -> None:
    agent, human = client(mock, mock_key("agent", 1)), client(mock, mock_key("human", 1))
    p = agent.actions.propose(proposal("e2e order"))
    assert p["policy"]["decision"] == "REQUIRE_APPROVAL"
    with pytest.raises(LevyrailError) as refused:  # an agent key cannot approve
        agent.actions.decide(
            p["action_id"], {"decision": "approve", "snapshot_hash": p["snapshot_hash"]}
        )
    assert refused.value.code == "forbidden_scope"
    human.actions.decide(
        p["action_id"], {"decision": "approve", "snapshot_hash": p["snapshot_hash"]}
    )
    t = agent.actions.issue_execution_token(p["action_id"])
    done = agent.actions.report_result(
        p["action_id"],
        {
            "execution_token": t["execution_token"],
            "outcome": "succeeded",
            "cost": {"state": "unknown"},
        },
    )
    assert done["execution_status"] == "SUCCEEDED"
    receipt = agent.actions.receipt(p["action_id"])
    assert receipt["schema"] == "levyrail.receipt.v1"
    # the agent's own word is not verification (hard rule 6)
    assert receipt["evidence_level"] == "self_reported"
    assert receipt["verification"]["status"] != "VERIFIED"
    # money is a string of micro-units, never a float (hard rule 1)
    assert isinstance(agent.budget.get()["held_micros"], str)


def stripe_refund_flow(mock: str, refunds: Any) -> Any:
    """A delegated `stripe.refund` end to end; the mock plays the verifier (F1 spec §8.5)."""
    agent, human = client(mock, mock_key("agent", 1)), client(mock, mock_key("human", 1))
    expires = datetime.now(timezone.utc) + timedelta(days=1)
    p = agent.actions.propose(
        {
            "type": "stripe.refund",
            "payload": {
                "payment_intent": "pi_3Abc",
                "amount": {"amount_micros": "50000000", "currency": "USD"},
                "reason": "requested_by_customer",
            },
            # a refund costs Levyrail nothing: the estimate is a declared 0
            "estimate": {"amount_micros": "0", "currency": "USD"},
            "expires_at": expires.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
        }
    )
    human.actions.decide(
        p["action_id"], {"decision": "approve", "snapshot_hash": p["snapshot_hash"]}
    )
    t = agent.actions.issue_execution_token(p["action_id"])
    token = agent.actions.receipt(p["action_id"])["execution"]["token"]
    assert token is not None
    issued = datetime.fromisoformat(token["issued_at"].replace("Z", "+00:00"))
    mock_control(mock, "/__mock/stripe-refunds", refunds(int(issued.timestamp())))
    agent.actions.report_result(
        p["action_id"],
        {
            "execution_token": t["execution_token"],
            "outcome": "succeeded",
            "external_action_id": "re_1",
            "cost": {"state": "unknown"},
        },
    )
    return agent.actions.receipt(p["action_id"])


def seeded(issued: int, **over: Any) -> dict[str, Any]:
    return {
        "id": "re_1",
        "payment_intent": "pi_3Abc",
        "amount": "5000",
        "currency": "usd",
        "status": "succeeded",
        "created": issued + 30,
        **over,
    }


def test_a_stripe_refund_is_verified_by_a_read_never_by_the_agents_word(mock: str) -> None:
    receipt = stripe_refund_flow(mock, lambda s: [seeded(s)])
    assert receipt["verification"]["status"] == "VERIFIED"
    assert receipt["evidence_level"] == "verified"
    assert receipt["verification"]["planned_checks"] == ["connector_read"]
    result = receipt["verification"]["results"][0]
    assert (result["check"], result["result"]) == ("connector_read", "pass")
    assert result["evidence"]["object_id"] == "re_1"
    assert result["evidence"]["amount_minor"] == "5000"  # a string, never a number


def test_a_refund_of_another_amount_is_a_mismatch_and_none_found_is_unknown(mock: str) -> None:
    wrong = stripe_refund_flow(mock, lambda s: [seeded(s, amount="4999")])
    assert wrong["verification"]["status"] == "FAILED"
    assert wrong["evidence_level"] == "self_reported"
    assert wrong["verification"]["results"][0]["evidence"]["failed"] == "amount"
    none = stripe_refund_flow(mock, lambda s: [])
    assert none["verification"]["status"] == "UNKNOWN"
    assert none["evidence_level"] == "self_reported"
    assert none["verification"]["results"][0]["evidence"]["error"] == "reported_not_in_payment"


def test_a_key_lists_only_its_own_actions_page_by_page(mock: str) -> None:
    other = client(mock, mock_key("agent", 2))
    for n in ["one", "two", "three"]:
        other.actions.propose(proposal(f"list {n}"))
    mine = [a["action_id"] for a in other.actions.list_all({"limit": 2})]
    assert len(mine) == 3
    theirs = [
        a["action_id"] for a in client(mock, mock_key("agent", 1)).actions.list_all({"limit": 50})
    ]
    assert not set(mine) & set(theirs)


def test_a_problem_is_a_levyrail_error_and_never_carries_the_key(mock: str) -> None:
    key = mock_key("agent", 1)
    with pytest.raises(LevyrailError) as e:
        client(mock, key).actions.get("01900000-0000-7000-8000-000000000000")
    assert (e.value.status, e.value.code, e.value.attempts) == (404, "not_found", 1)
    assert key not in repr(e.value) + str(e.value) + repr(vars(e.value))


def test_a_create_whose_answer_was_lost_is_resent_with_the_same_key(mock: str) -> None:
    agent = client(mock, mock_key("agent", 3))
    before = len(list(agent.actions.list_all()))
    mock_control(mock, "/__mock/inject", {"match": "^POST /v1/actions$", "fault": "drop_after"})
    assert agent.actions.propose(proposal("answer lost"))["action_id"]
    assert len(list(agent.actions.list_all())) == before + 1  # done once, not twice
    sent = [r for r in mock_control(mock, "/__mock/requests") if r["method"] == "POST"]
    keys = [r["headers"].get("idempotency-key") for r in sent[-2:] if r["path"] == "/v1/actions"]
    assert len(keys) == 2 and keys[0] is not None and keys[0] == keys[1]


def test_a_read_is_retried_after_a_503_and_waits_what_a_429_asks(mock: str) -> None:
    agent = client(mock, mock_key("agent", 1))
    count = len(mock_control(mock, "/__mock/requests"))
    mock_control(mock, "/__mock/inject", {"match": "^GET /v1/usage$", "fault": "503"})
    assert agent.usage.get()
    new = mock_control(mock, "/__mock/requests")[count:]
    assert [r["path"] for r in new] == ["/v1/usage", "/v1/usage"]  # the 503, then the answer
    SLEPT.clear()
    mock_control(mock, "/__mock/inject", {"match": "^GET /v1/usage$", "fault": "429"})
    assert agent.usage.get()
    assert len(SLEPT) == 1 and SLEPT[0] >= 1_000  # never sooner than Retry-After


def test_a_change_of_state_without_a_key_is_never_resent(mock: str) -> None:
    agent = client(mock, mock_key("agent", 1))
    p = agent.actions.propose(proposal("cancel me"))
    count = len(mock_control(mock, "/__mock/requests"))
    mock_control(mock, "/__mock/inject", {"match": "/cancel$", "fault": "drop_after"})
    with pytest.raises(LevyrailNetworkError) as e:
        agent.actions.cancel(p["action_id"])
    assert (e.value.outcome_unknown, e.value.attempts) == (True, 1)
    new = mock_control(mock, "/__mock/requests")[count:]
    assert [r["path"] for r in new].count(f"/v1/actions/{p['action_id']}/cancel") == 1
    # settled by reading, not by repeating
    assert agent.actions.get(p["action_id"])["status"]["authorization"] == "CANCELLED"


def test_the_quickstart_runs_against_the_mock(mock: str) -> None:
    env = {"LEVYRAIL_BASE_URL": mock, "LEVYRAIL_API_KEY": mock_key("agent", 4)}
    env |= {"LEVYRAIL_HUMAN_KEY": mock_key("human", 2), "PYTHONPATH": str(ROOT / "sdks/python/src")}
    script = ROOT / "sdks/python/examples/quickstart.py"
    done = subprocess.run(  # noqa: S603 (our own example)
        [sys.executable, str(script)], env=os.environ | env, capture_output=True, text=True
    )
    assert done.returncode == 0, done.stdout + done.stderr
    assert "policy says REQUIRE_APPROVAL" in done.stdout
    assert "receipt self_reported" in done.stdout


def test_the_stripe_refund_example_is_verified_against_the_mock(mock: str) -> None:
    env = {"LEVYRAIL_BASE_URL": mock, "LEVYRAIL_API_KEY": mock_key("agent", 5)}
    env |= {"LEVYRAIL_HUMAN_KEY": mock_key("human", 3), "LEVYRAIL_MOCK": "1"}
    env |= {"PYTHONPATH": str(ROOT / "sdks/python/src")}
    script = ROOT / "sdks/python/examples/stripe_refund.py"
    done = subprocess.run(  # noqa: S603 (our own example)
        [sys.executable, str(script)],
        env=os.environ | env,
        capture_output=True,
        text=True,
        timeout=50,
    )
    assert done.returncode == 0, done.stdout + done.stderr
    assert "receipt verified VERIFIED" in done.stdout
    assert "read pass re_1" in done.stdout
    # without the mock's refunds the same run is not verified: the agent's word is not enough
    env["LEVYRAIL_MOCK"] = "0"  # not the shell's: this run does not seed the mock
    mock_control(mock, "/__mock/stripe-refunds", [])
    done = subprocess.run(  # noqa: S603
        [sys.executable, str(script)],
        env=os.environ | env | {"LEVYRAIL_API_KEY": mock_key("agent", 6)},
        capture_output=True,
        text=True,
        timeout=50,
    )
    assert done.returncode == 0, done.stdout + done.stderr
    assert "receipt self_reported UNKNOWN" in done.stdout
