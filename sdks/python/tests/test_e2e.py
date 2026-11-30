"""The sample workflow through the Python SDK over real HTTP, against the mock API of
tests/contract/mock (held to the OpenAPI document by its own tests), run as a subprocess of
Node. The retry rule of docs/api-spec-v1.md section 1.8 against faults the server really makes."""

from __future__ import annotations

import datetime
import json
import shutil
import subprocess
import urllib.request
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from levyrail import Client, LevyrailError, LevyrailNetworkError

ROOT = Path(__file__).resolve().parents[3]
AGENT = "lr_test_agent_aaaaaaaaaaaa"
HUMAN = "lr_test_human_cccccccccccc"

pytestmark = pytest.mark.skipif(shutil.which("pnpm") is None, reason="needs pnpm to run the mock")


@pytest.fixture(scope="module")
def mock_url() -> Iterator[str]:
    process = subprocess.Popen(
        ["pnpm", "exec", "tsx", "tests/contract/mock/cli.ts"],  # noqa: S607
        cwd=ROOT,
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        assert process.stdout is not None
        line = process.stdout.readline().strip()
        assert line.startswith("listening http://127.0.0.1:"), line
        yield line.removeprefix("listening ")
    finally:
        process.terminate()
        process.wait(timeout=10)


def control(url: str, path: str, body: dict[str, Any] | None = None) -> Any:
    request = urllib.request.Request(
        f"{url}{path}",
        data=None if body is None else json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
        method="GET" if body is None else "POST",
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        raw = response.read()
        return json.loads(raw) if raw else None


def proposal(summary: str) -> dict[str, Any]:
    return {
        "type": "http.request",
        "payload": {
            "method": "POST",
            "url": "https://api.example.com/v1/orders",
            "summary": summary,
        },
        "estimate": {"amount_micros": "250000", "currency": "USD"},
        "expires_at": (
            datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=1)
        ).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }


def agent(url: str, slept: list[float] | None = None, **options: Any) -> Client:
    return Client(
        AGENT,
        base_url=url,
        sleep=(slept.append if slept is not None else (lambda _s: None)),
        **options,
    )


def test_the_sample_workflow(mock_url: str) -> None:
    client = agent(mock_url)
    proposed = client.actions.propose(proposal("order 1"))
    assert proposed["policy"]["decision"] == "REQUIRE_APPROVAL"
    action_id = proposed["action_id"]

    assert client.actions.get(action_id)["status"]["authorization"] == "PENDING"
    with pytest.raises(LevyrailError) as refused:  # an agent cannot approve
        client.actions.decide(
            action_id, {"decision": "approve", "snapshot_hash": proposed["snapshot_hash"]}
        )
    assert refused.value.code == "wrong_principal_kind"

    Client(HUMAN, base_url=mock_url).actions.decide(
        action_id, {"decision": "approve", "snapshot_hash": proposed["snapshot_hash"]}
    )
    token = client.actions.issue_execution_token(action_id)
    done = client.actions.report_result(
        action_id,
        {
            "execution_token": token["execution_token"],
            "outcome": "succeeded",
            "cost": {
                "state": "reported",
                "items": [
                    {
                        "provider_id": "stripe",
                        "provider_request_id": "req_py_1",
                        "amount_micros": "8341",
                    }
                ],
            },
        },
    )
    assert done["evidence_level"] == "self_reported"

    receipt = client.actions.receipt(action_id)
    assert receipt["receipt_id"] == f"rcpt_{action_id}"
    assert receipt["evidence_level"] == "self_reported"  # never verified by the customer's word
    assert receipt["cost"]["total"] == {"state": "known", "amount_micros": "8341"}
    assert client.budget.get(currency="USD")["spent_micros"] == "8341"
    listed = list(client.actions.list_all(limit=1))
    assert action_id in {a["action_id"] for a in listed}


def test_a_proposal_is_made_once_whatever_the_retries(mock_url: str) -> None:
    client = agent(mock_url)
    control(mock_url, "/__mock/inject", {"match": "POST /v1/actions$", "fault": "503"})
    before = len(list(client.actions.list_all()))
    proposed = client.actions.propose(proposal("after a 503"))
    posts = [
        r
        for r in control(mock_url, "/__mock/requests")
        if r["method"] == "POST" and r["path"] == "/v1/actions"
    ]
    last_two = posts[-2:]
    assert last_two[0]["headers"]["idempotency-key"] == last_two[1]["headers"]["idempotency-key"]
    after = len(list(client.actions.list_all()))
    assert after == before + 1
    assert proposed["action_id"]


def test_a_429_is_waited_out_and_a_dropped_connection_on_a_read_is_resent(mock_url: str) -> None:
    slept: list[float] = []
    client = agent(mock_url, slept)
    control(mock_url, "/__mock/inject", {"match": "GET /v1/usage", "fault": "429"})
    assert client.usage.get()["plan"] == "free"
    assert slept == [1.0]
    control(mock_url, "/__mock/inject", {"match": "GET /v1/usage", "fault": "drop"})
    assert client.usage.get()["plan"] == "free"


def test_a_cancel_that_got_no_answer_is_never_resent(mock_url: str) -> None:
    client = agent(mock_url)
    action_id = client.actions.propose(proposal("to cancel"))["action_id"]
    control(mock_url, "/__mock/inject", {"match": "POST /v1/actions/.+/cancel", "fault": "drop"})
    with pytest.raises(LevyrailNetworkError) as caught:
        client.actions.cancel(action_id)
    assert (caught.value.outcome_unknown, caught.value.attempts) == (True, 1)
    cancels = [r for r in control(mock_url, "/__mock/requests") if r["path"].endswith("/cancel")]
    assert len(cancels) == 1
    # the way out is to read
    assert client.actions.get(action_id)["status"]["authorization"] == "PENDING"


def test_a_proposal_whose_answer_was_lost_after_the_work_is_resent_with_the_same_key_once(
    mock_url: str,
) -> None:
    client = agent(mock_url)
    body = proposal("answer lost")
    before = len(list(client.actions.list_all()))
    control(mock_url, "/__mock/inject", {"match": "POST /v1/actions$", "fault": "drop_after"})
    proposed = client.actions.propose(body)
    assert len(list(client.actions.list_all())) == before + 1
    posts = [
        r
        for r in control(mock_url, "/__mock/requests")
        if r["method"] == "POST" and r["path"] == "/v1/actions"
    ]
    assert posts[-2]["headers"]["idempotency-key"] == posts[-1]["headers"]["idempotency-key"]
    assert proposed["action_id"]


def test_the_key_comes_back_when_a_proposal_never_gets_an_answer_and_replays_the_action(
    mock_url: str,
) -> None:
    client = agent(mock_url, max_retries=1)
    body = proposal("never answered")
    before = len(list(client.actions.list_all()))
    control(
        mock_url,
        "/__mock/inject",
        {"match": "POST /v1/actions$", "fault": "drop_after", "times": 2},
    )
    with pytest.raises(LevyrailNetworkError) as caught:
        client.actions.propose(body)
    e = caught.value
    assert (e.outcome_unknown, e.attempts) == (True, 2)
    assert e.idempotency_key is not None
    assert len(list(client.actions.list_all())) == before + 1  # done, and nobody was told
    same = client.actions.propose(body, idempotency_key=e.idempotency_key)
    assert len(list(client.actions.list_all())) == before + 1
    assert same["action_id"]


def test_a_cancel_whose_answer_was_lost_after_it_was_done_is_not_resent_and_reading_shows_it(
    mock_url: str,
) -> None:
    client = agent(mock_url)
    action_id = client.actions.propose(proposal("cancelled, answer lost"))["action_id"]
    control(
        mock_url, "/__mock/inject", {"match": "POST /v1/actions/.+/cancel", "fault": "drop_after"}
    )
    with pytest.raises(LevyrailNetworkError) as caught:
        client.actions.cancel(action_id)
    e = caught.value
    assert (e.outcome_unknown, e.attempts, e.idempotency_key) == (True, 1, None)
    assert client.actions.get(action_id)["status"]["authorization"] == "CANCELLED"


def test_a_slow_answer_is_a_timeout(mock_url: str) -> None:
    control(mock_url, "/__mock/inject", {"match": "GET /v1/usage", "fault": "slow", "times": 2})
    client = agent(mock_url, timeout_ms=200, max_retries=1)
    with pytest.raises(LevyrailNetworkError) as caught:
        client.usage.get()
    assert (caught.value.timed_out, caught.value.attempts) == (True, 2)


def test_a_problem_carries_its_code(mock_url: str) -> None:
    bad = proposal("bad")
    bad["estimate"]["currency"] = "usd"
    with pytest.raises(LevyrailError) as caught:
        agent(mock_url).actions.propose(bad)
    assert (caught.value.code, caught.value.status, caught.value.retryable) == (
        "validation_failed",
        400,
        False,
    )
