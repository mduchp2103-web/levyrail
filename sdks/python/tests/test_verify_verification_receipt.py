"""verify_verification_receipt (ADR-032 §3.6) against the shared vectors of
tests/contract/fixtures/verification-receipts/jws.json: the same steps and results as
verify_receipt (ADR-018 §6) for the schema `levyrail.verification_receipt.v1` and the header typ
`levyrail-verification+jws`. The two kinds have two entry points and refuse each other's header
before any payload is read."""

from __future__ import annotations

import json
import uuid
from pathlib import Path
from typing import Any

import pytest

from levyrail import (
    LEVYRAIL_ISSUER,
    SignatureVerdict,
    verify_receipt,
    verify_verification_receipt,
)
from levyrail._verification_payload import check_verification_receipt_payload

FIXTURES = Path(__file__).resolve().parents[3] / "tests" / "contract" / "fixtures"
VECTORS: dict[str, Any] = json.loads(
    (FIXTURES / "verification-receipts" / "jws.json").read_text("utf-8")
)
ACTION_VECTORS: dict[str, Any] = json.loads(
    (FIXTURES / "signed-receipts" / "jws.json").read_text("utf-8")
)
PAYLOAD: dict[str, Any] = VECTORS["payload"]
VID: str = PAYLOAD["verification_id"]
MAIN: dict[str, Any] = VECTORS["jwks"]["main"]
GOOD: str = VECTORS["cases"][0]["jws"]
SRC = Path(__file__).resolve().parents[1] / "src"


def name(case: dict[str, Any]) -> str:
    return str(case["name"])


@pytest.mark.parametrize("case", VECTORS["cases"], ids=name)
def test_the_shared_vectors(case: dict[str, Any]) -> None:
    v = verify_verification_receipt(
        case["jws"],
        VECTORS["jwks"][case["jwks"]],
        expected_verification_id=case["expected_verification_id"],
        expected_issuer=case["expected_issuer"],
    )
    assert {"result": v.result, "kid": v.kid} == case["expected"]
    # The payload is returned only for a signature that counts; otherwise at most as untrusted.
    if v.result in ("valid", "valid_key_retired"):
        assert v.payload is not None
        assert v.payload["iss"] == case["expected_issuer"]
        assert v.payload["verification_id"] == case["expected_verification_id"]
        assert v.untrusted_payload is None
    else:
        assert v.payload is None
        untrusted = v.result in ("key_revoked", "wrong_issuer")
        assert (v.untrusted_payload is not None) == untrusted, case["name"]


def test_the_vectors_reach_every_result() -> None:
    results = {c["expected"]["result"] for c in VECTORS["cases"]}
    assert results == {
        "valid",
        "valid_key_retired",
        "key_revoked",
        "unknown_kid",
        "invalid_signature",
        "malformed",
        "wrong_issuer",
    }


def test_the_verifier_of_actions_refuses_every_verification_receipt_at_the_header() -> None:
    """The reverse of the cross-kind cases: a verification's JWS given to verify_receipt is
    `malformed` (with its kid, the header being readable), never `valid`, whatever its key."""
    seen = 0
    for case in VECTORS["cases"]:
        if case["expected"]["result"] not in ("valid", "valid_key_retired", "key_revoked"):
            continue
        v = verify_receipt(
            case["jws"], VECTORS["jwks"][case["jwks"]], expected_issuer=case["expected_issuer"]
        )
        # Over the action cap (22029) the JWS is refused before its header is read: no kid.
        kid = case["expected"]["kid"] if len(case["jws"]) <= 22029 else None
        assert v == SignatureVerdict("malformed", kid), case["name"]
        seen += 1
    assert seen >= 3


def test_the_verifier_of_verifications_refuses_every_valid_action_receipt() -> None:
    seen = 0
    for case in ACTION_VECTORS["cases"]:
        if case["expected"]["result"] != "valid":
            continue
        v = verify_verification_receipt(
            case["jws"],
            ACTION_VECTORS["jwks"][case["jwks"]],
            expected_verification_id=VID,
            expected_issuer=case["expected_issuer"],
        )
        assert v.result == "malformed", case["name"]
        assert v.payload is None
        seen += 1
    assert seen >= 1


def test_the_expected_verification_id_is_required() -> None:
    """A verifier that did not bind the id would accept another verification's receipt."""
    with pytest.raises(TypeError):
        verify_verification_receipt(GOOD, MAIN)  # type: ignore[call-arg]
    v = verify_verification_receipt(GOOD, MAIN, expected_verification_id=VID)
    assert v.result == "valid"
    for other in ("", "not-a-uuid", VID.upper(), VID + "\n"):
        got = verify_verification_receipt(GOOD, MAIN, expected_verification_id=other)
        assert got.result == "malformed", other
        assert got.payload is None


def case_named(prefix: str) -> dict[str, Any]:
    [case] = [c for c in VECTORS["cases"] if c["name"].startswith(prefix)]
    found: dict[str, Any] = case
    return found


ANOTHER_ID = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1b99"


@pytest.mark.parametrize(
    "prefix", ["a retired key", "a revoked key", "another issuer in the payload"]
)
def test_the_id_is_bound_before_the_issuer_and_the_key_status(prefix: str) -> None:
    """A receipt for another verification is `malformed` whatever its key or issuer says, and it
    never carries a payload, not even an untrusted one (review F2: three mutants of the order
    survived without these)."""
    case = case_named(prefix)
    jwks = VECTORS["jwks"][case["jwks"]]
    own = verify_verification_receipt(
        case["jws"],
        jwks,
        expected_verification_id=VID,
        expected_issuer=case["expected_issuer"],
    )
    assert own.result == case["expected"]["result"]  # the control: its own id
    other = verify_verification_receipt(
        case["jws"],
        jwks,
        expected_verification_id=ANOTHER_ID,
        expected_issuer=case["expected_issuer"],
    )
    assert other == SignatureVerdict("malformed", case["expected"]["kid"])


def test_a_revoked_key_and_a_wrong_issuer_together_is_a_wrong_issuer() -> None:
    case = case_named("a revoked key")
    v = verify_verification_receipt(
        case["jws"],
        VECTORS["jwks"]["main"],
        expected_verification_id=VID,
        expected_issuer="https://api.other-issuer.com",
    )
    assert v.result == "wrong_issuer"
    assert v.payload is None and v.untrusted_payload is not None


@pytest.mark.parametrize("bad", [None, 5, b"x", uuid.UUID(VID), ["x"]])
def test_an_expected_id_that_is_not_a_string_is_the_callers_mistake(bad: Any) -> None:
    """The id comes from the caller, not from the receipt: a `uuid.UUID` or a missing column is
    a TypeError (as in the TypeScript SDK), never a verdict that calls a genuine receipt
    malformed (review F4)."""
    with pytest.raises(TypeError):
        verify_verification_receipt(GOOD, MAIN, expected_verification_id=bad)


def test_the_issuer_defaults_to_the_production_origin_and_none_means_the_same() -> None:
    assert LEVYRAIL_ISSUER == "https://api.levyrail.com"
    assert verify_verification_receipt(GOOD, MAIN, expected_verification_id=VID).result == "valid"
    assert (
        verify_verification_receipt(
            GOOD, MAIN, expected_verification_id=VID, expected_issuer=None
        ).result
        == "valid"
    )
    other = verify_verification_receipt(
        GOOD, MAIN, expected_verification_id=VID, expected_issuer="https://api.example.org"
    )
    assert other.result == "wrong_issuer"
    assert other.payload is None and other.untrusted_payload is not None


@pytest.mark.parametrize(
    "bad", [None, 5, b"x", [], {}, "", ".", "..", "a.b", "a.b.c.d", GOOD + "x", GOOD[:-2]]
)
def test_untrusted_input_never_raises(bad: Any) -> None:
    v = verify_verification_receipt(bad, MAIN, expected_verification_id=VID)
    assert v.result in ("malformed", "invalid_signature")
    assert v.payload is None
    unusable: list[Any] = [None, 5, [], {}, {"keys": 5}, {"keys": [None, 5, "x"]}]
    for jwks in unusable:
        assert (
            verify_verification_receipt(GOOD, jwks, expected_verification_id=VID).result
            == "unknown_kid"
        )


def test_the_verified_payload_is_exactly_the_reference_payload() -> None:
    v = verify_verification_receipt(GOOD, MAIN, expected_verification_id=VID)
    assert v.payload == PAYLOAD


# --- the payload, on its own (ADR-032 §3.6, ADR-018 §2) -------------------------------------


def changed(**kw: Any) -> dict[str, Any]:
    return {**PAYLOAD, **kw}


def test_the_reference_payload_is_in_form() -> None:
    assert check_verification_receipt_payload(PAYLOAD).ok


@pytest.mark.parametrize(
    "value",
    [
        None,
        [],
        "x",
        changed(schema="levyrail.verification_receipt.v2"),
        changed(schema="levyrail.signed_receipt.v1"),
        changed(extra="x"),
        changed(cost="0"),
        changed(execution={"status": "SUCCEEDED", "closed_at": None}),
        changed(verdict="PASSED"),
        changed(verdict="verified"),
        changed(verdict=None),
        changed(code="x"),  # VERIFIED with a code
        changed(verdict="MISMATCH", code=None),
        changed(since_by="agent"),
        changed(since="2026-12-24T12:00:00Z"),
        changed(since="2026-12-24T12:00:00.000+00:00"),
        changed(since="2026-02-30T12:00:00.000Z"),
        changed(object_sha256="A" * 64),
        changed(object_sha256="a" * 63),
        changed(expected_sha256=True),
        changed(tier="fast"),
        changed(matched_by="guess"),
        changed(matched_by=None),  # VERIFIED always has a match
        changed(iss="https://" + ".".join(["a" * 63] * 5)),  # a host over 253 characters
        changed(verification_id="0B6F3F0E-6A0E-4C3E-9A51-6B1D2F6E1B01"),
        changed(duplicate_of="nope"),
        changed(rechecks_of=7),
        changed(failed=1),
        changed(external_sha256=1.5),
        changed(provider="Notion"),
        changed(type="notion"),
        changed(iss="http://api.levyrail.com"),
        changed(checks="x"),
        changed(checks=[{"check": 1, "result": "pass", "checked_at": "2026-12-24T12:00:00.000Z"}]),
        changed(
            checks=[{"check": "A", "result": "pass", "checked_at": "2026-12-24T12:00:00.000Z"}]
        ),
        changed(
            checks=[{"check": "a\n", "result": "pass", "checked_at": "2026-12-24T12:00:00.000Z"}]
        ),
        changed(checks=[{"check": "a", "result": "pass", "checked_at": None}]),
        changed(checks=[{"check": "a", "result": "pass", "checked_at": "2026-12-24T12:00:00Z"}]),
        # equal times, mixed types: the order comparison must not be reached with an int
        changed(
            checks=[
                {"check": 1, "result": "pass", "checked_at": "2026-12-24T12:00:00.000Z"},
                {"check": "a", "result": "pass", "checked_at": "2026-12-24T12:00:00.000Z"},
            ]
        ),
        changed(checks=[{"check": "a", "result": "pass"}]),
        changed(checks=[{"check": "a", "result": "ok", "checked_at": "2026-12-24T12:00:00.000Z"}]),
        changed(
            checks=[
                {
                    "check": "a",
                    "result": "pass",
                    "checked_at": "2026-12-24T12:00:00.000Z",
                    "evidence": "x",
                }
            ]
        ),
        changed(
            checks=[
                {"check": "b", "result": "pass", "checked_at": "2026-12-24T12:00:00.000Z"},
                {"check": "a", "result": "pass", "checked_at": "2026-12-24T12:00:00.000Z"},
            ]
        ),
    ],
)
def test_a_payload_out_of_form_is_refused(value: Any) -> None:
    got = check_verification_receipt_payload(value)
    assert not got.ok and got.payload is None
    assert got.path is not None and got.problem is not None


def test_a_missing_key_is_refused_at_its_path() -> None:
    for key in PAYLOAD:
        value = {k: v for k, v in PAYLOAD.items() if k != key}
        got = check_verification_receipt_payload(value)
        assert not got.ok, key
        assert got.path == f"$.{key}", key


def test_the_module_keeps_the_standard_library_only() -> None:
    text = (SRC / "levyrail" / "_verification_payload.py").read_text("utf-8")
    imports = {
        line.split()[1].split(".")[0]
        for line in text.splitlines()
        if line.startswith(("import ", "from "))
    }
    assert imports <= {"__future__", "re", "dataclasses", "datetime", "typing", "levyrail"}
