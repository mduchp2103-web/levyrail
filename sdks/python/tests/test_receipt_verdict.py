"""verify_receipt_signatures and compare_receipt (ADR-018 §6) against the shared receipt-level
vectors of tests/contract/fixtures/signed-receipts/receipts.json (TEST KEYS only, made by
generate_receipts.py), the same cases the TypeScript SDK passes
(packages/sdk-ts/test/receipt-verdict.test.ts), plus what the vectors do not reach."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pytest

from levyrail import (
    Comparison,
    compare_receipt,
    instant_ms,
    verify_receipt,
    verify_receipt_signatures,
)

FIXTURES = (
    Path(__file__).resolve().parents[3] / "tests" / "contract" / "fixtures" / "signed-receipts"
)
CASES: list[dict[str, Any]] = json.loads((FIXTURES / "receipts.json").read_text("utf-8"))["cases"]
JWKS: dict[str, Any] = json.loads((FIXTURES / "jws.json").read_text("utf-8"))["jwks"]
VALID: dict[str, Any] = next(c for c in CASES if c["name"] == "valid")


def name(case: dict[str, Any]) -> str:
    return str(case["name"])


@pytest.mark.parametrize("case", CASES, ids=name)
def test_the_shared_vectors(case: dict[str, Any]) -> None:
    v = verify_receipt_signatures(
        case["receipt"], JWKS[case["jwks"]], expected_issuer=case["expected_issuer"]
    )
    got: dict[str, Any] = {"result": v.result, "receipt_version": v.receipt_version}
    if v.signed_result is not None:
        got["signed_result"] = v.signed_result
    if v.fields is not None:
        got["fields"] = list(v.fields)
    if v.earlier_revoked is not None:
        got["earlier_revoked"] = v.earlier_revoked
    assert got == case["expected"]
    # earlier_revoked is always there on valid and valid_key_retired, never on another result
    assert (v.earlier_revoked is not None) == (v.result in ("valid", "valid_key_retired"))
    # the payload comes back only for a verdict that rests on a signature that counts
    signed = v.result in ("valid", "valid_key_retired", "older_version_signed")
    assert (v.payload is not None) == signed
    reason = case["receipt"].get("unsigned_reason")
    assert v.unsigned_reason == (reason if isinstance(reason, str) else None)


def test_covers_every_result_but_key_revoked_anchored_before() -> None:
    seen = {c["expected"]["result"] for c in CASES}
    assert seen >= {
        "unsigned",
        "valid",
        "valid_key_retired",
        "key_revoked",
        "unknown_kid",
        "invalid_signature",
        "malformed",
        "wrong_issuer",
        "payload_mismatch",
        "older_version_signed",
    }


@pytest.mark.parametrize(
    "receipt",
    [
        None,
        "x",
        [],
        {"signatures": "x"},
        {"signatures": None},
        {"signatures": [None]},
        {"signatures": [{"receipt_version": 0, "jws": "a.b.c"}]},
        {"signatures": [{"receipt_version": 1.5, "jws": "a.b.c"}]},
        {"signatures": [{"receipt_version": True, "jws": "a.b.c"}]},
        {"signatures": [{"receipt_version": 2**53, "jws": "a.b.c"}]},
        {"signatures": [{"receipt_version": float("inf"), "jws": "a.b.c"}]},
        {"signatures": [{"receipt_version": 1, "kid": "lr-202612-00000000", "jws": 7}]},
        {"signatures": [{} for _ in range(1001)]},
    ],
)
def test_never_raises_on_a_receipt_out_of_form(receipt: Any) -> None:
    assert verify_receipt_signatures(receipt, JWKS["main"]).result in ("malformed", "unsigned")


def _with(receipt: dict[str, Any], **changes: Any) -> dict[str, Any]:
    return {**receipt, **changes}


def test_a_label_written_as_a_float_is_the_same_version() -> None:
    # JSON.parse reads 1.0 as the number 1, so the TypeScript SDK accepts it
    entries = [
        {**e, "receipt_version": float(e["receipt_version"])}
        for e in VALID["receipt"]["signatures"]
    ]
    v = verify_receipt_signatures(_with(VALID["receipt"], signatures=entries), JWKS["main"])
    assert (v.result, v.receipt_version) == ("valid", 1)


def test_a_missing_kid_label_is_malformed() -> None:
    entries = [{k: x for k, x in e.items() if k != "kid"} for e in VALID["receipt"]["signatures"]]
    v = verify_receipt_signatures(_with(VALID["receipt"], signatures=entries), JWKS["main"])
    assert v.result == "malformed"


def _payload() -> dict[str, Any]:
    v = verify_receipt(VALID["receipt"]["signatures"][0]["jws"], JWKS["main"])
    assert v.payload is not None
    return v.payload


def test_compare_matches_the_receipt_it_was_signed_for() -> None:
    p = _payload()
    assert compare_receipt(p, VALID["receipt"]) == Comparison("match")
    other = _with(VALID["receipt"], schema="levyrail.receipt.v9")
    assert compare_receipt(p, other) == Comparison("payload_mismatch", ("schema",))
    assert compare_receipt(p, None) == Comparison("payload_mismatch", ("schema",))


def test_compare_names_every_field_that_differs_together() -> None:
    r = _with(VALID["receipt"], type="cms.update_post", evidence_level="observed")
    assert compare_receipt(_payload(), r) == Comparison(
        "payload_mismatch", ("type", "verification.evidence_level")
    )


def test_compare_reads_a_receipt_version_only_where_shown() -> None:
    p = _payload()
    for same in (1, 1.0):
        assert compare_receipt(p, _with(VALID["receipt"], receipt_version=same)).result == "match"
    for other in (2, True, "1"):
        assert compare_receipt(p, _with(VALID["receipt"], receipt_version=other)) == Comparison(
            "payload_mismatch", ("receipt_version",)
        )


def test_compare_counts_a_generic_targets_host_as_absent() -> None:
    generic = {
        "kind": "generic",
        "host": "shop-a.example.com",
        "url": "https://shop-a.example.com/",
    }
    assert compare_receipt(_payload(), _with(VALID["receipt"], target=generic)) == Comparison(
        "payload_mismatch", ("target.host",)
    )


@pytest.mark.parametrize("undoes", [None, "absent"])
def test_compare_reads_a_null_undoes_as_absent(undoes: Any) -> None:
    r = dict(VALID["receipt"])
    if undoes is None:
        r["undoes"] = None
    assert compare_receipt(_payload(), r).result == "match"


def test_compare_refuses_a_duplicate_or_out_of_form_check() -> None:
    check = {"check": "post_status", "result": "pass", "checked_at": "2026-12-16T14:00:05.120Z"}
    for results in ([check, check], [{**check, "checked_at": "yesterday"}], "x", [None]):
        r = _with(VALID["receipt"], verification={"status": "VERIFIED", "results": results})
        assert compare_receipt(_payload(), r) == Comparison(
            "payload_mismatch", ("verification.checks",)
        )


def _ms(t: str) -> int:
    return int(datetime.fromisoformat(t).timestamp() * 1000)


def test_instant_ms_reads_rfc3339_as_whole_milliseconds_truncating() -> None:
    ms = _ms("2026-12-16T14:00:00.123+00:00")
    for t in (
        "2026-12-16T14:00:00.123Z",
        "2026-12-16T14:00:00.123999Z",
        "2026-12-16T15:00:00.123+01:00",
        "2026-12-16T13:30:00.123-00:30",
    ):
        assert instant_ms(t) == ms, t
    assert instant_ms("2026-12-16T14:00:00Z") == _ms("2026-12-16T14:00:00+00:00")
    assert instant_ms("2028-02-29T00:00:00Z") == _ms("2028-02-29T00:00:00+00:00")
    assert instant_ms("1969-12-31T23:59:59.999Z") == -1
    assert instant_ms("0100-01-01T00:00:00Z") == int(
        (
            datetime(100, 1, 1, tzinfo=timezone.utc) - datetime(1970, 1, 1, tzinfo=timezone.utc)
        ).total_seconds()
        * 1000
    )


@pytest.mark.parametrize(
    "t",
    [
        "2026-12-16 14:00:00Z",
        "2026-12-16T14:00:00",
        "2026-12-16T14:00:00Z\n",
        "\uff12026-12-16T14:00:00Z",  # a full-width digit
        7,
        None,
        True,
        "2026-13-40T00:00:00Z",
        "2026-02-30T00:00:00Z",
        "2026-04-31T00:00:00Z",
        "2026-12-16T24:00:00Z",
        "2026-12-16T14:60:00Z",
        "2026-12-16T14:00:60Z",
        "0000-01-01T00:00:00Z",
        # Date.UTC reads years 0-99 as 1900-1999, so the TypeScript SDK refuses them too
        "0050-01-01T00:00:00Z",
        "2026-12-16T14:00:00+24:00",
        "2026-12-16T14:00:00+01:60",
    ],
)
def test_instant_ms_refuses_what_is_not_an_instant(t: Any) -> None:
    assert instant_ms(t) is None
