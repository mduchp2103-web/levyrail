"""verify_receipt (ADR-018 §6) against the shared JWS vectors of
tests/contract/fixtures/signed-receipts/jws.json (TEST KEYS only, made by generate_jws.py), the same
cases the TypeScript SDK passes (packages/sdk-ts/test/receipt-verify.test.ts), plus what the vectors
do not reach."""

from __future__ import annotations

import base64
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from levyrail import LEVYRAIL_ISSUER, SignatureVerdict, canonical_bytes, verify_receipt

FIXTURES = (
    Path(__file__).resolve().parents[3] / "tests" / "contract" / "fixtures" / "signed-receipts"
)
VECTORS: dict[str, Any] = json.loads((FIXTURES / "jws.json").read_text("utf-8"))
MAIN: dict[str, Any] = VECTORS["jwks"]["main"]
GOOD: str = VECTORS["cases"][0]["jws"]
SRC = Path(__file__).resolve().parents[1] / "src"


def name(case: dict[str, Any]) -> str:
    return str(case["name"])


@pytest.mark.parametrize("case", VECTORS["cases"], ids=name)
def test_the_shared_vectors(case: dict[str, Any]) -> None:
    v = verify_receipt(
        case["jws"], VECTORS["jwks"][case["jwks"]], expected_issuer=case["expected_issuer"]
    )
    assert {"result": v.result, "kid": v.kid} == case["expected"]
    # The payload is returned only for a signature that counts; otherwise at most as untrusted.
    if v.result in ("valid", "valid_key_retired"):
        assert v.payload is not None
        assert v.payload["iss"] == case["expected_issuer"]
        assert v.untrusted_payload is None
    else:
        assert v.payload is None
        # Only a signature that checked out, with a payload in form, carries the untrusted payload.
        untrusted = v.result in ("key_revoked", "wrong_issuer")
        assert (v.untrusted_payload is not None) == untrusted, case["name"]


def test_the_vectors_reach_every_result() -> None:
    assert len(VECTORS["cases"]) >= 56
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


def test_expects_the_production_issuer_unless_told_otherwise() -> None:
    assert LEVYRAIL_ISSUER == "https://api.levyrail.com"
    assert verify_receipt(GOOD, MAIN).result == "valid"


def test_no_issuer_means_the_production_issuer() -> None:
    assert verify_receipt(GOOD, MAIN, expected_issuer=None).result == "valid"
    other = {**MAIN, "issuer": "https://api.example.com"}
    assert verify_receipt(GOOD, other, expected_issuer=None).result == "wrong_issuer"


def test_an_engine_without_ed25519_is_an_error_not_a_result(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def unsupported(data: bytes) -> Ed25519PublicKey:
        raise UnsupportedAlgorithm("ed25519 is not supported by this version of OpenSSL.")

    monkeypatch.setattr(Ed25519PublicKey, "from_public_bytes", staticmethod(unsupported))
    with pytest.raises(UnsupportedAlgorithm):
        verify_receipt(GOOD, MAIN)


def test_the_verdict_is_frozen() -> None:
    v = verify_receipt(GOOD, MAIN)
    with pytest.raises(AttributeError):
        v.result = "malformed"  # type: ignore[misc]
    assert SignatureVerdict("malformed", None) == SignatureVerdict("malformed", None)


def test_refuses_what_is_not_a_jwks_or_not_a_jws_without_raising() -> None:
    jwks_list: list[Any] = [None, {}, {"keys": "x"}, {"issuer": LEVYRAIL_ISSUER, "keys": [None]}]
    for jwks in [*jwks_list, [], "x"]:
        assert verify_receipt(GOOD, jwks).result == "unknown_kid"
    # A caller without type checks may pass anything as the JWS.
    jws_list: list[Any] = ["", "a.b", "a.b.c", "x" * 22030, 1, None, b"a.b.c", "é.b.c"]
    for jws in jws_list:
        assert verify_receipt(jws, MAIN) == SignatureVerdict("malformed", None)


def test_treats_a_kid_listed_twice_or_a_key_of_the_wrong_length_as_absent() -> None:
    key = MAIN["keys"][0]
    for keys in [
        [key, key],
        [{**key, "x": key["x"][:42]}],
        # An oversized x is refused before it is decoded, without an error.
        [{**key, "x": "A" * 200_000}],
        [{**key, "x": 32}],
        [{**key, "alg": "ES256"}],
    ]:
        assert verify_receipt(GOOD, {**MAIN, "keys": keys}).result == "unknown_kid"


def test_does_not_trust_a_jwks_without_an_issuer() -> None:
    assert verify_receipt(GOOD, {"keys": MAIN["keys"]}).result == "wrong_issuer"


def test_a_key_the_engine_refuses_is_absent(monkeypatch: pytest.MonkeyPatch) -> None:
    def refuse(data: bytes) -> Ed25519PublicKey:
        raise ValueError("not a point on the curve")

    monkeypatch.setattr(Ed25519PublicKey, "from_public_bytes", staticmethod(refuse))
    assert verify_receipt(GOOD, MAIN).result == "unknown_kid"


# --- A header or payload the vectors do not hold, signed with a TEST KEY made here ---

TEST_KEY = Ed25519PrivateKey.from_private_bytes(bytes(range(32)))  # TEST KEY, never a Levyrail key
KID = "lr-202612-0000beef"
JWKS = {
    "issuer": LEVYRAIL_ISSUER,
    "keys": [
        {
            "kty": "OKP",
            "crv": "Ed25519",
            "alg": "EdDSA",
            "use": "sig",
            "kid": KID,
            "x": base64.urlsafe_b64encode(
                TEST_KEY.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
            )
            .rstrip(b"=")
            .decode(),
            "status": "active",
            "retired_at": None,
            "revoked_at": None,
        }
    ],
}
HEADER = canonical_bytes({"alg": "EdDSA", "kid": KID, "typ": "levyrail-receipt+jws"})


def b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def sign(header: bytes, payload: bytes) -> str:
    signed = f"{b64(header)}.{b64(payload)}"
    return f"{signed}.{b64(TEST_KEY.sign(signed.encode()))}"


def good_payload() -> dict[str, Any]:
    v = verify_receipt(GOOD, MAIN)
    assert v.payload is not None
    return v.payload


def test_the_test_key_signs_a_valid_receipt() -> None:
    v = verify_receipt(sign(HEADER, canonical_bytes(good_payload())), JWKS)
    assert v == SignatureVerdict("valid", KID, payload=good_payload())


@pytest.mark.parametrize(
    "header",
    [
        b"{",
        b"[]",
        b"null",
        b'"lr-202612-0000beef"',
        b'{"alg":"EdDSA","kid":7,"typ":"levyrail-receipt+jws"}',
        b'{"alg":"EdDSA","kid":"lr-202613-0000beef","typ":"levyrail-receipt+jws"}',
        # JSON.parse refuses NaN, so the TypeScript verifier reads no kid here either.
        b'{"alg":"EdDSA","kid":"lr-202612-0000beef","typ":"levyrail-receipt+jws","x":NaN}',
        b"[" * 7000 + b"]" * 7000,  # deep nesting: a result, never a RecursionError
        b"\xff",
    ],
)
def test_a_header_that_is_not_json_with_a_kid_gives_no_kid(header: bytes) -> None:
    jws = sign(header, canonical_bytes(good_payload()))
    assert verify_receipt(jws, JWKS) == SignatureVerdict("malformed", None)


@pytest.mark.parametrize(
    "payload",
    [
        b"{",
        b"[]",
        b"null",
        b'{"receipt_version":NaN}',
        b'{"receipt_version":Infinity}',
        b"[" * 7000 + b"]" * 7000,  # deep nesting: a result, never a RecursionError
        b"1" * 5000,  # more digits than int() reads by default
        b'"\\ud800"',
    ],
)
def test_a_well_signed_payload_that_is_not_one_is_malformed(payload: bytes) -> None:
    assert verify_receipt(sign(HEADER, payload), JWKS) == SignatureVerdict("malformed", KID)


def test_a_header_nested_deeply_is_malformed_with_or_without_its_kid() -> None:
    # Python before 3.12 reaches its recursion limit here and reads no kid; 3.12+ and TS read it.
    deep = HEADER[:-1] + b',"x":' + b"[" * 1100 + b"]" * 1100 + b"}"
    v = verify_receipt(sign(deep, canonical_bytes(good_payload())), JWKS)
    assert v.result == "malformed"
    assert v.kid in (KID, None)
    assert v.payload is None and v.untrusted_payload is None


def test_a_float_version_in_otherwise_jcs_form_is_malformed() -> None:
    text = canonical_bytes(good_payload()).replace(b'"receipt_version":1', b'"receipt_version":1.0')
    assert verify_receipt(sign(HEADER, text), JWKS) == SignatureVerdict("malformed", KID)


def test_an_issuer_the_caller_does_not_expect_is_wrong_issuer() -> None:
    jws = sign(HEADER, canonical_bytes(good_payload()))
    v = verify_receipt(jws, JWKS, expected_issuer="https://api.example.com")
    assert v == SignatureVerdict("wrong_issuer", KID, untrusted_payload=good_payload())


# --- Without the optional extra ---


_INSTALL_HINT = (
    r'pip install "levyrail\[verify\]" '
    r'\(from a checkout: pip install "\./sdks/python\[verify\]"\)'
)


def test_without_cryptography_the_call_says_what_to_install(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setitem(sys.modules, "cryptography.exceptions", None)
    monkeypatch.setitem(sys.modules, "cryptography.hazmat.primitives.asymmetric.ed25519", None)
    with pytest.raises(
        ImportError,
        match=_INSTALL_HINT,
    ):
        verify_receipt(GOOD, MAIN)
    # Even for input it would refuse: the missing extra is said first, whatever the input.
    with pytest.raises(
        ImportError,
        match=_INSTALL_HINT,
    ):
        verify_receipt("", None)


def test_the_base_package_imports_without_cryptography() -> None:
    # A fresh interpreter where `import cryptography` fails: `import levyrail` must still work.
    script = (
        "import sys\n"
        "sys.modules['cryptography'] = None\n"
        "import levyrail\n"
        "assert not [m for m in sys.modules if m.startswith('cryptography.')]\n"
        "try:\n"
        "    levyrail.verify_receipt('', None)\n"
        "except ImportError as e:\n"
        "    print(e)\n"
    )
    out = subprocess.run(  # noqa: S603 (our own interpreter and script)
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        check=True,
        env={"PYTHONPATH": str(SRC)},
    )
    assert re.search(_INSTALL_HINT, out.stdout)
