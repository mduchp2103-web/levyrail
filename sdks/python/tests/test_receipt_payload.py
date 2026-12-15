"""The RFC 8785 canonicalizer and the signed payload check (ADR-018 §2, §6; ADR-020 §3.6) against
the shared vectors of tests/contract/fixtures/signed-receipts/, the same ones the TypeScript SDK
passes (packages/sdk-ts/test/receipt-payload.test.ts)."""

from __future__ import annotations

import decimal
import enum
import json
from pathlib import Path
from typing import Any

import pytest

from levyrail import (
    CanonicalizeError,
    canonical_bytes,
    canonicalize,
    check_signed_receipt_payload,
)
from levyrail._canonical import MAX_DEPTH

FIXTURES = (
    Path(__file__).resolve().parents[3] / "tests" / "contract" / "fixtures" / "signed-receipts"
)
CANON: dict[str, Any] = json.loads((FIXTURES / "canonicalize.json").read_text("utf-8"))
PAYLOADS: dict[str, Any] = json.loads((FIXTURES / "payloads.json").read_text("utf-8"))


def name(case: dict[str, Any]) -> str:
    return str(case["name"])


@pytest.mark.parametrize("case", CANON["canonicalize"], ids=name)
def test_canonicalize(case: dict[str, Any]) -> None:
    assert canonicalize(json.loads(case["input_json"])) == case["expected"]


@pytest.mark.parametrize("case", CANON["refuse"], ids=name)
def test_no_canonical_form(case: dict[str, Any]) -> None:
    # json.loads takes NaN, Infinity, 1e400 (as inf) and lone surrogates; canonicalize refuses them.
    with pytest.raises(CanonicalizeError):
        canonicalize(json.loads(case["input_json"]))


def test_canonical_bytes_are_utf8() -> None:
    assert canonical_bytes({"b": "€", "a": 1}) == '{"a":1,"b":"€"}'.encode()


def test_refuses_what_json_cannot_carry() -> None:
    deep: Any = []
    for _ in range(MAX_DEPTH):
        deep = [deep]
    for bad in [{1: "a"}, (1, 2), {1, 2}, object(), b"x", deep, 2**1100]:
        with pytest.raises(CanonicalizeError):
            canonicalize(bad)
    ok: Any = []
    for _ in range(MAX_DEPTH - 1):
        ok = [ok]
    assert canonicalize(ok) == "[" * MAX_DEPTH + "]" * MAX_DEPTH


def test_numbers_beyond_the_shared_vectors() -> None:
    cases = {
        2**53 + 1: "9007199254740992",
        -(2**60): "-1152921504606847000",
        1e21: "1e+21",
        -1e-7: "-1e-7",
        123.456: "123.456",
        0.000001: "0.000001",
        -0.0: "0",
        True: "true",
        None: "null",
    }
    for value, text in cases.items():
        assert canonicalize(value) == text, value


@pytest.mark.parametrize("case", PAYLOADS["valid"], ids=name)
def test_accepts(case: dict[str, Any]) -> None:
    r = check_signed_receipt_payload(case["payload"])
    assert r.ok and r.payload == case["payload"]
    assert canonicalize(case["payload"]) == case["canonical"]


@pytest.mark.parametrize("case", PAYLOADS["invalid"], ids=name)
def test_refuses(case: dict[str, Any]) -> None:
    r = check_signed_receipt_payload(case["payload"])
    assert not r.ok and r.path == case["path"]


def test_receipt_version_as_json_numbers() -> None:
    base = PAYLOADS["valid"][0]["payload"]
    # JSON 2.0 is the number 2, as in JavaScript; a bool is not a number.
    assert check_signed_receipt_payload({**base, "receipt_version": 2.0}).ok
    for bad in [False, 2.5, 2**53]:
        assert not check_signed_receipt_payload({**base, "receipt_version": bad}).ok
    others: list[Any] = [None, "x", 1, []]
    for other in others:
        assert check_signed_receipt_payload(other).path == "$"


def test_unknown_keys_reported_in_javascript_key_order() -> None:
    # Object.keys lists array-index keys first, in numeric order; the TS check reports that one.
    base = PAYLOADS["valid"][0]["payload"]
    cases = [
        ({"zz": 1, "12": 1}, "$.12"),
        ({"zz": 1, "4294967294": 1, "3": 1}, "$.3"),
        ({"zz": 1, "4294967295": 1}, "$.zz"),
        ({"zz": 1, "01": 1, "-1": 1}, "$.zz"),
    ]
    for extra, path in cases:
        r = check_signed_receipt_payload({**base, **extra})
        assert (r.path, r.problem) == (path, "unknown key"), extra
    ver = base["verification"]
    check = {**ver["checks"][0], "extra": 1, "0": 1}
    ver = {**ver, "checks": [check, *ver["checks"][1:]]}
    r = check_signed_receipt_payload({**base, "verification": ver})
    assert r.path == "$.verification.checks[0].0"


def test_numbers_do_not_depend_on_the_decimal_context() -> None:
    with decimal.localcontext() as ctx:
        ctx.prec = 6
        assert canonicalize(0.1234567891) == "0.1234567891"
        assert canonicalize(2**60) == "1152921504606847000"


def test_int_subclasses_are_written_as_numbers() -> None:
    class Loud(int):
        def __str__(self) -> str:
            return "I!"

    class Level(enum.IntEnum):
        A = 1

    assert canonicalize([Loud(5), Level.A]) == "[5,1]"
