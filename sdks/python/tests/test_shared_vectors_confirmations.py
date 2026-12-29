"""The shared vectors of ``verify_confirmation`` (ADR-034 §3.3), read from
``tests/contract/fixtures/confirmations/jws.json``: the same cases that the TypeScript verifier
runs. The file comes with the contract PR of the TypeScript verifier; until it is on this branch
the test skips."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from levyrail import verify_confirmation

PATH = Path(__file__).resolve().parents[3] / "tests/contract/fixtures/confirmations/jws.json"
if not PATH.exists():  # pragma: no cover - the file is not on every branch yet
    pytest.skip("the shared confirmation vectors are not on this branch", allow_module_level=True)

DATA = json.loads(PATH.read_text("utf-8"))
CASES = DATA["cases"]


def test_the_vector_file_has_cases_and_the_keys_it_names() -> None:
    assert len(CASES) > 20
    assert {c["jwks"] for c in CASES} <= set(DATA["jwks"])


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_the_answer_is_the_shared_one(case: dict[str, Any]) -> None:
    v = verify_confirmation(
        case["jws"],
        DATA["jwks"][case["jwks"]],
        expected_confirmation_id=case["expected_confirmation_id"],
        expected_issuer=case["expected_issuer"],
    )
    expected = case["expected"]
    assert v.result == expected["result"]
    if "kid" in expected:
        assert v.kid == expected["kid"]
