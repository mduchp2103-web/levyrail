"""The shared vectors of the evidence pack verifiers (ADR-034 §4.2, §4.4), read from
``tests/contract/fixtures/evidence-packs/packs.json``: the same cases that the TypeScript verifiers
run. Every field of the answer is compared: the pack's result, audience and manifest signature, and
for the proofs each signature, each anchor entry and each confirmation line.

The file comes with the contract PR of the TypeScript verifier. Until it is on this branch the test
skips, and it never passes by reading nothing: a file with no cases fails."""

from __future__ import annotations

import base64
import json
from pathlib import Path
from typing import Any

import pytest

from levyrail import verify_evidence_pack_proofs

PATH = Path(__file__).resolve().parents[3] / "tests/contract/fixtures/evidence-packs/packs.json"
if not PATH.exists():  # pragma: no cover - the file is not on every branch yet
    pytest.skip("the shared evidence pack vectors are not on this branch", allow_module_level=True)

DATA = json.loads(PATH.read_text("utf-8"))
CASES = DATA["cases"]


def test_the_vector_file_has_cases_and_the_keys_it_names() -> None:
    assert len(CASES) > 100
    assert {c["jwks"] for c in CASES} <= set(DATA["jwks"])


def answer(case: dict[str, Any]) -> dict[str, Any]:
    v = verify_evidence_pack_proofs(
        base64.b64decode(case["pack"]),
        DATA["jwks"][case["jwks"]],
        expected_kind=case["expected_kind"],
        expected_receipt_id=case["expected_receipt_id"],
        expected_issuer=case["expected_issuer"],
    )
    proofs = None
    if v.signatures is not None:
        proofs = {
            "signatures": [s.result for s in v.signatures],
            "anchors": [
                {
                    "period": a.period,
                    "index": a.index,
                    "result": a.result,
                    "signature_index": a.signature_index,
                    "confirmation_id": a.confirmation_id,
                }
                for a in v.anchors or []
            ],
            "confirmations": [
                {
                    "confirmation_id": c.confirmation_id,
                    "line": c.line,
                    "result": c.verdict.result,
                    "receipt_match": c.receipt_match,
                }
                for c in v.confirmations or []
            ],
        }
    return {
        "result": v.pack.result,
        "audience": v.pack.audience,
        "signature": v.pack.signature.result if v.pack.signature else None,
        "proofs": proofs,
    }


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_the_answer_is_the_shared_one(case: dict[str, Any]) -> None:
    assert answer(case) == case["expected"]


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_the_files_nobody_checked_are_the_shared_ones(case: dict[str, Any]) -> None:
    v = verify_evidence_pack_proofs(
        base64.b64decode(case["pack"]),
        DATA["jwks"][case["jwks"]],
        expected_kind=case["expected_kind"],
        expected_receipt_id=case["expected_receipt_id"],
        expected_issuer=case["expected_issuer"],
    )
    assert v.not_checked == case["not_checked"]
