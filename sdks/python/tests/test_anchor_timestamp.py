"""The optional `timestamp` of an anchor entry (ADR-035 §3.4; `AnchorTimestamp` of
packages/contracts/src/api/receipt-anchor.ts): allowed on all three kinds of entry, held to the
contract's closed form, and any other form is `malformed`. The entry's proof is the same with or
without it: the stamp is outside the signature and outside the leaf, so it never changes whether
a proof is `included`. Checking the token itself (`matches_receipt`) is a later step."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from levyrail import verify_anchor_proof, verify_receipt_anchors
from test_anchor_other_kinds import (
    C_ENTRY,
    CONFIRMATION,
    V_ENTRY,
    VERIFICATION,
)
from test_receipt_anchors import MAIN, REVOKED, anchored

_SHARED = json.loads(
    (
        Path(__file__).resolve().parents[3] / "tests/contract/fixtures/receipt-anchors/anchors.json"
    ).read_text("utf-8")
)["cases"][0]

TOKEN = "ab" * 32
PENDING: dict[str, Any] = {"status": "pending", "gen_time": None, "tsa": None, "token_sha256": None}
STAMPED: dict[str, Any] = {
    "status": "stamped",
    "gen_time": "2026-12-25T00:00:01.250Z",
    "tsa": "CN=Test TSA,O=Example\\C3\\A9",
    "token_sha256": TOKEN,
}
FAILED: dict[str, Any] = {"status": "failed", "gen_time": None, "tsa": None, "token_sha256": None}

CASES: list[tuple[str, str, dict[str, Any]]] = [
    ("receipt", _SHARED["jws"], _SHARED["anchor"]),
    ("verification", VERIFICATION, V_ENTRY),
    ("confirmation", CONFIRMATION, C_ENTRY),
]


def result(kind: str, jws: str, entry: dict[str, Any]) -> str:
    return verify_anchor_proof(jws, entry, kind=kind).result  # type: ignore[arg-type]


@pytest.mark.parametrize(("kind", "jws", "entry"), CASES, ids=[c[0] for c in CASES])
@pytest.mark.parametrize("stamp", [PENDING, STAMPED, FAILED], ids=["pending", "stamped", "failed"])
def test_an_entry_with_a_well_formed_timestamp_is_proven_as_without_it(
    kind: str, jws: str, entry: dict[str, Any], stamp: dict[str, Any]
) -> None:
    assert result(kind, jws, entry) == "included"
    assert result(kind, jws, {**entry, "timestamp": stamp}) == "included"


@pytest.mark.parametrize(
    "stamp",
    [
        None,  # absent is allowed; null is not
        [],
        "pending",
        {},
        {**PENDING, "status": "stamping"},
        {**PENDING, "status": None},
        {**PENDING, "extra": 1},
        {k: v for k, v in PENDING.items() if k != "tsa"},
        {**PENDING, "gen_time": "2026-12-25T00:00:01.250Z"},  # set only when stamped
        {**PENDING, "tsa": "CN=Test"},
        {**PENDING, "token_sha256": TOKEN},
        {**FAILED, "token_sha256": TOKEN},
        {**STAMPED, "gen_time": None},  # all three are set when stamped
        {**STAMPED, "tsa": None},
        {**STAMPED, "token_sha256": None},
        {**STAMPED, "gen_time": "2026-12-25T00:00:01Z"},  # one spelling of a time
        {**STAMPED, "gen_time": "2026-12-25 00:00:01.250Z"},
        {**STAMPED, "gen_time": "2026-02-30T00:00:01.250Z"},  # a date that does not exist
        {**STAMPED, "gen_time": 1766620801250},
        {**STAMPED, "tsa": ""},
        {**STAMPED, "tsa": "x" * 257},
        {**STAMPED, "tsa": "CN=caf\u00e9"},  # printable ASCII only: the worker escapes the rest
        {**STAMPED, "tsa": "CN=Test\n"},
        {**STAMPED, "tsa": 7},
        {**STAMPED, "token_sha256": TOKEN.upper()},
        {**STAMPED, "token_sha256": TOKEN[:-1]},
        {**STAMPED, "token_sha256": 7},
    ],
    ids=lambda s: repr(s)[:60],
)
@pytest.mark.parametrize(("kind", "jws", "entry"), CASES, ids=[c[0] for c in CASES])
def test_a_timestamp_of_another_form_is_malformed(
    kind: str, jws: str, entry: dict[str, Any], stamp: Any
) -> None:
    assert result(kind, jws, {**entry, "timestamp": stamp}) == "malformed"


def test_the_longest_tsa_name_of_256_characters_is_one_form() -> None:
    stamp = {**STAMPED, "tsa": "x" * 256}
    assert result("verification", VERIFICATION, {**V_ENTRY, "timestamp": stamp}) == "included"


def test_a_stamp_never_makes_a_bad_proof_good() -> None:
    bad = {**V_ENTRY, "root": "00" * 32, "timestamp": STAMPED}
    assert result("verification", VERIFICATION, bad) == "not_included"


def test_a_stamped_entry_goes_through_verify_receipt_anchors_and_a_bad_one_is_malformed() -> None:
    receipt = anchored(REVOKED, [0])
    (entry,) = receipt["anchors"]
    for stamp, want in (
        (PENDING, "included"),
        (STAMPED, "included"),
        ({**PENDING, "tsa": "x"}, "malformed"),
    ):
        stamped = {**receipt, "anchors": [{**entry, "timestamp": stamp}]}
        proof = verify_receipt_anchors(stamped, MAIN).signatures[0].proof
        assert proof is not None and proof.result == want, stamp
