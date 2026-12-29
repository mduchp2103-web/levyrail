"""Which listed key is used (ADR-018 section 6 "Keys", as amended): the cases shared with the
TypeScript library, tests/contract/fixtures/signed-receipts/key-shape.json."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import pytest

from levyrail import verify_receipt

DIR = Path(__file__).resolve().parents[3] / "tests" / "contract" / "fixtures" / "signed-receipts"
JWS: dict[str, Any] = json.loads((DIR / "jws.json").read_text("utf-8"))
CASES: list[dict[str, Any]] = json.loads((DIR / "key-shape.json").read_text("utf-8"))["cases"]
GOOD: str = next(c["jws"] for c in JWS["cases"] if c["name"] == "valid: an active key")


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_a_listed_key_is_used_only_as_a_public_signing_key(case: dict[str, Any]) -> None:
    jwks: dict[str, Any] = copy.deepcopy(JWS["jwks"]["main"])
    jwks["keys"][0].update(case["set"])
    assert verify_receipt(GOOD, jwks).result == ("valid" if case["usable"] else "unknown_kid")
