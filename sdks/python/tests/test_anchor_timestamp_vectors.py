"""The shared vectors of the optional `timestamp` of an anchor entry (ADR-035 §3.4),
tests/contract/fixtures/receipt-anchors/timestamps.json: each case gives the kind of JWS, an
unsigned compact JWS (TEST values), an anchor entry and the expected verdict, the same file the
TypeScript SDK passes (packages/sdk-ts/test/anchor-timestamp.test.ts)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from levyrail import verify_anchor_proof

FIXTURES = Path(__file__).resolve().parents[3] / "tests" / "contract" / "fixtures"
CASES: list[dict[str, Any]] = json.loads(
    (FIXTURES / "receipt-anchors" / "timestamps.json").read_text("utf-8")
)["cases"]


def name(case: dict[str, Any]) -> str:
    return str(case["name"])


@pytest.mark.parametrize("case", CASES, ids=name)
def test_the_shared_vectors(case: dict[str, Any]) -> None:
    v = verify_anchor_proof(case["jws"], case["anchor"], kind=case["kind"])
    got: dict[str, Any] = {"result": v.result}
    if v.root is not None:
        got.update(root=v.root, period=v.period, tree_size=v.tree_size)
    assert got == case["expected"]


def test_the_file_covers_every_kind_and_both_sides_of_the_form() -> None:
    assert {c["kind"] for c in CASES} == {"receipt", "verification", "confirmation"}
    assert {c["expected"]["result"] for c in CASES} >= {
        "included",
        "malformed",
        "not_included",
        "label_mismatch",
    }
