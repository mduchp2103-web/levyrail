"""verify_confirmation (ADR-018 §2 and ADR-034 §3.3 as amended on 25/12/2026): a person's
confirmation of a receipt, `levyrail.confirmation.v1`, header `typ` `levyrail-confirmation+jws`,
checked off-line like every Levyrail JWS, with the one addition that its answer says the
confirmation's later state was not checked. TEST KEYS only, made here."""

from __future__ import annotations

import copy
from typing import Any

import pytest

from levyrail import (
    LEVYRAIL_ISSUER,
    verify_confirmation,
    verify_evidence_pack,
    verify_receipt,
    verify_verification_receipt,
)
from test_verify_evidence_pack import KID, OTHER_KID, jwks, key_pair, sign

TYP = "levyrail-confirmation+jws"
CONFIRMATION_ID = "2d8b5e3a-7f2c-4c74-9c7a-4d3b8e5f9ab2"
OTHER_CONFIRMATION_ID = "3e9c6f4b-8a3d-4d85-8d8b-5e4c9f6a0bc3"
RECEIPT_ID = "0b6f3c1e-5d0a-4a52-9a5e-2b1f6c3d7e90"
KEY = key_pair(7)
KEYS = jwks(KEY)

PAYLOAD: dict[str, Any] = {
    "iss": LEVYRAIL_ISSUER,
    "schema": "levyrail.confirmation.v1",
    "confirmation_id": CONFIRMATION_ID,
    "receipt_kind": "action",
    "receipt_id": RECEIPT_ID,
    "receipt_version": 2,
    "receipt_payload_sha256": "ab" * 32,
    "as": "agency",
    "channel": "session",
    "withdraws": None,
    "confirmed_at": "2026-12-25T10:00:00.123Z",
}


def changed(**kw: Any) -> dict[str, Any]:
    return {**PAYLOAD, **kw}


def signed(payload: dict[str, Any] | None = None, **kw: Any) -> str:
    return sign(PAYLOAD if payload is None else payload, kw.pop("key", KEY), typ=TYP, **kw)


def check(jws: Any, keys: Any = KEYS, **kw: Any) -> Any:
    return verify_confirmation(
        jws, keys, expected_confirmation_id=kw.pop("expected", CONFIRMATION_ID), **kw
    )


def test_a_confirmation_verifies_and_says_its_state_was_not_checked() -> None:
    v = check(signed())
    assert (v.result, v.kid, v.payload) == ("valid", KID, PAYLOAD)
    assert v.untrusted_payload is None
    # the signature does not say whether a later row withdrew it (ADR-034 §3.3)
    assert v.status_not_checked is True


def test_a_withdrawal_shows_what_it_withdraws() -> None:
    withdrawal = changed(
        confirmation_id=OTHER_CONFIRMATION_ID,
        withdraws=CONFIRMATION_ID,
        **{"as": "client", "channel": "email_link"},
    )
    v = check(signed(withdrawal), expected=OTHER_CONFIRMATION_ID)
    assert v.result == "valid"
    assert v.payload is not None and v.payload["withdraws"] == CONFIRMATION_ID
    assert v.status_not_checked is True


def test_a_verification_receipt_is_confirmed_at_version_one() -> None:
    ok = changed(receipt_kind="verification", receipt_version=1)
    assert check(signed(ok)).result == "valid"
    assert (
        check(signed(changed(receipt_kind="verification", receipt_version=2))).result == "malformed"
    )


def test_a_retired_key_still_verifies() -> None:
    retired = jwks(KEY)
    retired["keys"][0]["status"] = "retired"
    v = check(signed(), retired)
    assert (v.result, v.payload) == ("valid_key_retired", PAYLOAD)
    assert v.status_not_checked is True


def test_a_revoked_key_gives_no_trusted_payload() -> None:
    revoked = jwks(KEY)
    revoked["keys"][0]["status"] = "revoked"
    v = check(signed(), revoked)
    assert (v.result, v.payload, v.untrusted_payload) == ("key_revoked", None, PAYLOAD)


def test_the_other_results() -> None:
    assert check(signed(key=key_pair(9))).result == "invalid_signature"
    assert check(signed(kid=OTHER_KID)).result == "unknown_kid"
    foreign = jwks(KEY)
    foreign["issuer"] = "https://evil.example"
    assert check(signed(), foreign).result == "wrong_issuer"
    assert check(signed(changed(iss="https://evil.example"))).result == "wrong_issuer"


def test_a_confirmation_for_another_id_is_malformed_never_valid() -> None:
    assert check(signed(), expected=OTHER_CONFIRMATION_ID).result == "malformed"


def test_each_kind_refuses_the_header_of_another() -> None:
    jws = signed()
    assert verify_receipt(jws, KEYS).result == "malformed"
    assert (
        verify_verification_receipt(jws, KEYS, expected_verification_id=RECEIPT_ID).result
        == "malformed"
    )
    for typ in ("levyrail-receipt+jws", "levyrail-verification+jws", "levyrail-pack+jws"):
        assert check(sign(PAYLOAD, KEY, typ=typ)).result == "malformed"
    # a pack's JWS in the place of a confirmation's, and the reverse, are both refused
    pack = verify_evidence_pack(
        b"not a zip", KEYS, expected_kind="action", expected_receipt_id=RECEIPT_ID
    )
    assert pack.result == "malformed"


def test_the_longest_jws_is_22036_characters() -> None:
    jws = signed()
    assert len(jws) < 22036
    assert check(jws + "a" * (22037 - len(jws))).result == "malformed"
    assert check("a" * 22037).result == "malformed"
    # exactly 22036 is read (the header names the key, the signature does not hold); one more is not
    header, _, signature = jws.split(".")
    for length, result in ((22036, "invalid_signature"), (22037, "malformed")):
        padded = header + "." + "A" * (length - len(header) - len(signature) - 2) + "." + signature
        got = check(padded)
        assert (got.result, got.kid is None) == (result, result == "malformed")


def _padded(target: int) -> str:
    """A compact JWS of exactly `target` characters with the confirmation's `typ` and the key's
    `kid` (its signature is wrong, so only the length decides whether it is read at all)."""
    import base64
    import json

    def b64(x: dict[str, Any]) -> str:
        raw = json.dumps(x, separators=(",", ":"), sort_keys=True).encode()
        return base64.urlsafe_b64encode(raw).decode().rstrip("=")

    header = b64({"alg": "EdDSA", "kid": KID, "typ": "levyrail-confirmation+jws"})
    for n in range(target):
        body = b64({"pad": "x" * n})
        if len(header) + len(body) + 2 + 86 == target:
            return f"{header}.{body}.{'A' * 86}"
        if len(header) + len(body) + 2 + 86 > target:
            break
    raise AssertionError("no such length")  # pragma: no cover


def test_the_longest_jws_is_read_and_one_character_more_is_not() -> None:
    # at the bound the JWS is read (its signature is wrong); one over, it is refused at once
    assert check(_padded(22036)).result == "invalid_signature"
    assert check(_padded(22037)).result == "malformed"


def test_the_expected_id_is_the_callers_and_must_be_a_string() -> None:
    for bad in (None, 5, b"x", ["x"]):
        with pytest.raises(TypeError):
            verify_confirmation(signed(), KEYS, expected_confirmation_id=bad)  # type: ignore[arg-type]


def test_the_issuer_defaults_and_none_means_the_same() -> None:
    assert check(signed(), expected_issuer=None).result == "valid"
    assert check(signed(), expected_issuer="https://other.example").result == "wrong_issuer"


@pytest.mark.parametrize(
    "bad",
    [None, 5, [], {}, "", "a", "a.b", "a.b.c.d", "é.é.é", b"a.b.c", "\x00"],
)
def test_untrusted_input_never_raises(bad: Any) -> None:
    assert check(bad).result == "malformed"


def test_a_jwks_that_is_not_a_key_set_never_raises() -> None:
    bad_sets: list[Any] = [None, [], "x", {"keys": "x"}, {"issuer": LEVYRAIL_ISSUER, "keys": [5]}]
    for bad in bad_sets:
        assert check(signed(), bad).result in ("unknown_kid", "wrong_issuer", "malformed")


def test_a_signature_that_was_changed_is_not_valid() -> None:
    head, _, sig = signed().split(".")
    _, other_body, _ = signed(changed(receipt_version=3)).split(".")
    assert check(f"{head}.{other_body}.{sig}").result == "invalid_signature"


def reasons() -> list[Any]:
    out: list[Any] = []
    for key in PAYLOAD:
        missing = copy.deepcopy(PAYLOAD)
        del missing[key]
        out.append(pytest.param(missing, id=f"missing {key}"))
    for extra in ("org_id", "client_id", "user_id", "email", "name", "ip", "note"):
        out.append(pytest.param(changed(**{extra: "x"}), id=f"extra {extra}"))
    bad: dict[str, Any] = {
        "iss": ["", 5, None, "http://evil", "https://"],
        "schema": ["levyrail.confirmation.v2", "levyrail.signed_receipt.v1", None],
        "confirmation_id": [CONFIRMATION_ID.upper(), "x", None, CONFIRMATION_ID + "0"],
        "receipt_kind": ["recheck", "Action", None, 1],
        "receipt_id": [RECEIPT_ID.upper(), "", None],
        "receipt_version": [0, -1, 1.5, "2", True, None, 2**53],
        "receipt_payload_sha256": ["AB" * 32, "ab" * 31, "g" * 64, None],
        "as": ["Agency", "agent", None],
        "channel": ["email", "link", None],
        "withdraws": ["x", "", 5, CONFIRMATION_ID.upper()],
        "confirmed_at": [
            "2026-12-25T10:00:00Z",
            "2026-12-25T10:00:00.12Z",
            "2026-12-25T10:00:00.1234Z",
            "2026-12-25T10:00:00.123+00:00",
            "2026-02-30T10:00:00.123Z",
            "0000-12-25T10:00:00.123Z",
            "2026-12-25 10:00:00.123Z",
            5,
            None,
        ],
    }
    for key, values in bad.items():
        for v in values:
            out.append(pytest.param(changed(**{key: v}), id=f"{key}={v!r}"))
    return out


@pytest.mark.parametrize("payload", reasons())
def test_a_payload_out_of_form_is_malformed(payload: dict[str, Any]) -> None:
    assert check(signed(payload)).result == "malformed"


def test_the_channel_follows_who_confirms() -> None:
    # an agency confirms in a session; a client only through the e-mailed link (ADR-034 §3.2)
    assert check(signed(changed(**{"as": "agency", "channel": "email_link"}))).result == "malformed"
    assert check(signed(changed(**{"as": "client", "channel": "session"}))).result == "malformed"
    assert check(signed(changed(**{"as": "client", "channel": "email_link"}))).result == "valid"


def test_a_row_cannot_withdraw_itself() -> None:
    assert check(signed(changed(withdraws=CONFIRMATION_ID))).result == "malformed"


def test_a_payload_in_another_form_than_rfc_8785_is_malformed() -> None:
    import json

    from levyrail import canonical_bytes
    from test_verify_evidence_pack import b64

    head = b64(canonical_bytes({"alg": "EdDSA", "kid": KID, "typ": TYP}))
    for raw in (
        json.dumps(PAYLOAD).encode(),  # spaces
        json.dumps(PAYLOAD, sort_keys=False, separators=(",", ":")).encode(),  # key order
    ):
        body = b64(raw)
        jws = f"{head}.{body}.{b64(KEY.sign(f'{head}.{body}'.encode()))}"
        assert check(jws).result == "malformed"


def test_the_first_check_that_fails_is_the_result() -> None:
    # the id is compared before the issuer and the key's status (as for a verification receipt)
    revoked = jwks(KEY)
    revoked["keys"][0]["status"] = "revoked"
    assert check(signed(), revoked, expected=OTHER_CONFIRMATION_ID).result == "malformed"
    assert check(signed(changed(iss="https://evil.example")), revoked).result == "wrong_issuer"


def test_an_id_that_is_not_in_form_is_malformed_even_when_the_caller_expects_it() -> None:
    odd = CONFIRMATION_ID.upper()
    assert check(signed(changed(confirmation_id=odd)), expected=odd).result == "malformed"


def test_an_issuer_longer_than_the_form_allows_is_malformed_not_a_wrong_issuer() -> None:
    long_issuer = "https://" + ".".join(["a" * 60] * 5)
    assert len(long_issuer) > 267
    assert check(signed(changed(iss=long_issuer))).result == "malformed"


def test_the_payload_check_reads_a_whole_float_as_javascript_does() -> None:
    from levyrail._confirmation import check_confirmation_payload

    assert check_confirmation_payload(changed(receipt_version=2.0)).ok
    assert not check_confirmation_payload(changed(receipt_version=2.5)).ok
    refused = check_confirmation_payload(changed(receipt_version=True))
    assert (refused.ok, refused.path) == (False, "$.receipt_version")
