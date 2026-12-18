"""instant_ms against the shared vectors of tests/contract/fixtures/signed-receipts/instants.json,
which the TypeScript SDK's instantMs runs too: each valid case's value was computed there with
datetime, independently of both SDKs."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from levyrail import instant_ms

FIXTURE = Path(__file__).parents[3] / "tests/contract/fixtures/signed-receipts/instants.json"
CASES: list[dict[str, Any]] = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]


def test_both_kinds_of_case() -> None:
    assert sum(c["ms"] is None for c in CASES) > 20
    assert sum(c["ms"] is not None for c in CASES) > 10


@pytest.mark.parametrize("c", CASES, ids=[json.dumps(c["t"]) for c in CASES])
def test_the_shared_vectors(c: dict[str, Any]) -> None:
    assert instant_ms(c["t"]) == c["ms"]
