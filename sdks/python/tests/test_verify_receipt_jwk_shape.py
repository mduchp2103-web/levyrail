"""A key of the JWKS is used only when it has the shape of ADR-018 section 5 and section 6 "Keys",
as amended: a public signing key. One that is marked for another use (``use`` not ``sig``,
``key_ops`` other than exactly ``["verify"]``) or that carries a private member (``d``) is
treated as absent (Fable audit round 6). The published key has ``use: "sig"``."""

from __future__ import annotations

import copy
from typing import Any

import pytest

from levyrail import canonical_bytes, verify_receipt, verify_verification_receipt
from test_verify_receipt import HEADER, JWKS, good_payload, sign


def _with(**member: Any) -> dict[str, Any]:
    jwks: dict[str, Any] = copy.deepcopy(JWKS)
    key: dict[str, Any] = jwks["keys"][0]
    key.update(member)
    return jwks


def _result(jwks: dict[str, Any]) -> str:
    return verify_receipt(sign(HEADER, canonical_bytes(good_payload())), jwks).result


def test_the_published_shape_is_valid() -> None:
    assert _result(JWKS) == "valid"
    assert _result(_with(key_ops=["verify"])) == "valid"


@pytest.mark.parametrize(
    "member",
    [
        {"use": "enc"},
        {"use": ""},
        {"use": None},
        {"key_ops": ["encrypt"]},
        {"key_ops": ["sign", "verify"]},
        {"key_ops": None},
        {"key_ops": []},
        {"key_ops": "verify"},
        {"d": "AAAA"},
    ],
    ids=[
        "use enc",
        "use empty",
        "use null",
        "key_ops encrypt",
        "key_ops sign and verify",
        "key_ops null",
        "key_ops empty",
        "key_ops text",
        "d",
    ],
)
def test_a_key_marked_for_another_use_or_with_a_private_member_is_absent(
    member: dict[str, Any],
) -> None:
    assert _result(_with(**member)) == "unknown_kid"


def test_the_same_rule_holds_for_a_verification_receipt() -> None:
    # `_find_key` serves every receipt kind; a verification receipt of the shared vectors
    from test_verify_verification_receipt import GOOD, MAIN, VID

    def result(jwks: dict[str, Any]) -> str:
        return verify_verification_receipt(GOOD, jwks, expected_verification_id=VID).result

    assert result(MAIN) == "valid"
    for member in ({"use": "enc"}, {"key_ops": ["sign", "verify"]}, {"d": "AAAA"}):
        jwks = copy.deepcopy(MAIN)
        jwks["keys"][0].update(member)
        assert result(jwks) == "unknown_kid"
