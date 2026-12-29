"""A key listed before it is active (ADR-018 section 6 "Keys", as amended): the cases shared with
the TypeScript library, tests/contract/fixtures/signed-receipts/key-activation.json."""

from __future__ import annotations

import base64
import copy
import json
import time
from pathlib import Path
from typing import Any

import pytest

from levyrail import (
    verify_confirmation,
    verify_evidence_pack,
    verify_receipt,
    verify_verification_receipt,
)

DIR = Path(__file__).resolve().parents[3] / "tests" / "contract" / "fixtures" / "signed-receipts"
JWS: dict[str, Any] = json.loads((DIR / "jws.json").read_text("utf-8"))
CASES: list[dict[str, Any]] = json.loads((DIR / "key-activation.json").read_text("utf-8"))["cases"]
GOOD: str = next(c["jws"] for c in JWS["cases"] if c["name"] == "valid: an active key")


def _with(change: dict[str, Any]) -> dict[str, Any]:
    jwks: dict[str, Any] = copy.deepcopy(JWS["jwks"]["main"])
    jwks["keys"][0].update(change)
    return jwks


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_a_listed_key_counts_only_from_its_activation(case: dict[str, Any]) -> None:
    v = verify_receipt(GOOD, _with(case["set"]))
    assert v.result == case["result"]
    assert (v.payload is not None) == (case["result"] == "valid")


def test_a_set_that_does_not_name_the_time_keeps_working() -> None:
    jwks = _with({})
    del jwks["keys"][0]["activated_at"]
    assert verify_receipt(GOOD, jwks).result == "valid"


@pytest.mark.parametrize(
    ("before_ms", "result"), [(300_001, "unknown_kid"), (300_000, "valid"), (0, "valid")]
)
def test_the_same_set_works_from_five_minutes_before_the_time(
    monkeypatch: pytest.MonkeyPatch, before_ms: int, result: str
) -> None:
    at = 1_803_859_200_000  # 2027-03-01T00:00:00Z
    monkeypatch.setattr(time, "time_ns", lambda: (at - before_ms) * 1_000_000)
    jwks = _with({"activated_at": "2027-03-01T00:00:00.000Z"})
    assert verify_receipt(GOOD, jwks).result == result


@pytest.mark.parametrize(
    "name",
    ["verification-receipts/jws.json", "confirmations/jws.json", "evidence-packs/packs.json"],
)
def test_every_other_kind_of_signature_follows(name: str) -> None:
    """Every kind finds its key in one place; this holds a later split to the rule."""
    data: dict[str, Any] = json.loads((DIR.parent / name).read_text("utf-8"))
    c = data["cases"][0]

    def run(change: dict[str, Any]) -> str:
        keys: dict[str, Any] = copy.deepcopy(data["jwks"]["main"])
        for k in keys["keys"]:
            k.update(change)
        if name.startswith("verification"):
            wanted = c["expected_verification_id"]
            return verify_verification_receipt(
                c["jws"], keys, expected_verification_id=wanted
            ).result
        if name.startswith("confirmations"):
            wanted = c["expected_confirmation_id"]
            return verify_confirmation(c["jws"], keys, expected_confirmation_id=wanted).result
        return verify_evidence_pack(
            base64.b64decode(c["pack"]),
            keys,
            expected_kind="action",
            expected_receipt_id=c["expected_receipt_id"],
        ).result

    assert run({}) == "valid"
    assert run({"activated_at": "9999-12-31T23:59:59.999Z"}) == "unknown_kid"
