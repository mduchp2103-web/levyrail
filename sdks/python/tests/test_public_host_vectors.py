"""The SDK's copy of the public-host rule (spec §6.6), on the vectors that define it:
tests/contract/fixtures/signed-receipts/public-host.json (issue #1394), the same file the contract
and the TypeScript SDK run. A signed payload carries the host the rule shows, so the check accepts
exactly the shown hosts, and refuses every input the rule changes (a port) or leaves out."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from levyrail import check_signed_receipt_payload

FILE = (
    Path(__file__).resolve().parents[3]
    / "tests"
    / "contract"
    / "fixtures"
    / "signed-receipts"
    / "public-host.json"
)
VECTORS: dict[str, Any] = json.loads(FILE.read_text("utf-8"))
AGREED_MINIMUM = 100


def payload(host: str) -> dict[str, Any]:
    return {
        "iss": "https://api.levyrail.com",
        "schema": "levyrail.signed_receipt.v1",
        "action_id": "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1a01",
        "receipt_version": 1,
        "type": "cms.publish_post",
        "snapshot": {"hash": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"},
        "target": {"host": host},
        "execution": {"status": "SUCCEEDED", "closed_at": "2026-12-16T14:00:00.000Z"},
        "verification": {
            "status": "VERIFIED",
            "evidence_level": "verified",
            "checks": [
                {"check": "post_status", "result": "pass", "checked_at": "2026-12-16T14:00:05.120Z"}
            ],
        },
    }


def accepts(host: str) -> bool:
    return check_signed_receipt_payload(payload(host)).ok


def test_at_least_the_agreed_minimum() -> None:
    assert VECTORS["minimum"] >= AGREED_MINIMUM
    assert len(VECTORS["vectors"]) >= VECTORS["minimum"]
    vectors = VECTORS["vectors"]
    assert len({v["input"] for v in vectors}) == len(vectors)
    assert {v["public"] is None for v in vectors} == {True, False}
    for v in vectors:
        assert sorted(v) == ["input", "public", "why"]
        assert v["input"] is None or isinstance(v["input"], str)
        assert v["public"] is None or isinstance(v["public"], str)


@pytest.mark.parametrize("v", VECTORS["vectors"], ids=lambda v: repr(v["input"]))
def test_vector(v: dict[str, Any]) -> None:
    if v["public"] is not None:
        assert accepts(v["public"])
    if v["input"] is not None:
        assert accepts(v["input"]) == (v["input"] == v["public"])
