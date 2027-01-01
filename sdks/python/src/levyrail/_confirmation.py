"""A person's confirmation of a receipt (ADR-034 §3.3, ADR-018 §2): `levyrail.confirmation.v1`,
header `typ` `levyrail-confirmation+jws`. Levyrail recorded and signed it: it is not that person's
signature, it says nothing about who the person is, and it adds no verification. The signature
cannot say whether a later row withdrew it, so the answer always carries `status_not_checked`.
The payload form is the same checks as the TypeScript contract (`ConfirmationPayload`)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from levyrail._receipt_payload import (
    _HASH,
    _ISSUER,
    _UUID,
    PayloadCheck,
    _Bad,
    _exact,
    _one_of,
    _text,
    _time,
)
from levyrail._verify_receipt import LEVYRAIL_ISSUER, SignatureVerdict, _verify_jws

CONFIRMATION_V1 = "levyrail.confirmation.v1"
_TYP = "levyrail-confirmation+jws"
#: A 16 KiB payload with this header and the signature (ADR-018a §2.4).
_MAX_CONFIRMATION_JWS = 22036

_KEYS = [
    "iss",
    "schema",
    "confirmation_id",
    "receipt_kind",
    "receipt_id",
    "receipt_version",
    "receipt_payload_sha256",
    "as",
    "channel",
    "withdraws",
    "confirmed_at",
]


@dataclass(frozen=True)
class ConfirmationVerdict(SignatureVerdict):
    """A `SignatureVerdict` for a confirmation's JWS. `status_not_checked` is always true: a lone
    JWS cannot show that a withdrawal came later, so a `valid` is never "still confirmed". Read
    the live list of the receipt (`GET …/confirmations`) or a newer pack for the state.

    A withdrawal (`payload["withdraws"]` is an id, not None) is `valid` as well, and in a pack it
    can have `receipt_match` true: it confirms nothing. Read `payload["withdraws"]` first."""

    status_not_checked: bool = True


def _parse(v: Any) -> dict[str, Any]:
    if not isinstance(v, dict):
        raise _Bad("$", "not an object")
    if v.get("schema") != CONFIRMATION_V1:
        raise _Bad("$.schema", "not a known schema")
    top = _exact(v, "$", _KEYS)
    if len(_text(top["iss"], "$.iss", _ISSUER)) > 8 + 253 + 6:
        raise _Bad("$.iss", "too long")
    own = _text(top["confirmation_id"], "$.confirmation_id", _UUID)
    kind = _one_of(top["receipt_kind"], "$.receipt_kind", ("action", "verification"))
    _text(top["receipt_id"], "$.receipt_id", _UUID)
    rv = top["receipt_version"]
    # bool is an int in Python; a JSON 2.0 is the number 2, as in JavaScript.
    integral = isinstance(rv, int) or (isinstance(rv, float) and rv.is_integer())
    if isinstance(rv, bool) or not integral or not 1 <= rv <= 2**53 - 1:
        raise _Bad("$.receipt_version", "not an integer of at least 1")
    _text(top["receipt_payload_sha256"], "$.receipt_payload_sha256", _HASH)
    who = _one_of(top["as"], "$.as", ("agency", "client"))
    channel = _one_of(
        top["channel"], "$.channel", ("session", "email_link", "agency_registered_email")
    )
    if top["withdraws"] is not None:
        _text(top["withdraws"], "$.withdraws", _UUID)
    _time(top["confirmed_at"], "$.confirmed_at")
    # an agency confirms in a session; a client only through the e-mailed link (ADR-034 §3.2)
    if (who == "agency") != (channel == "session"):
        raise _Bad(
            "$.channel", "agency is session, client is email_link or agency_registered_email"
        )
    if kind == "verification" and rv != 1:
        raise _Bad("$.receipt_version", "a verification is version 1")
    if top["withdraws"] == own:
        raise _Bad("$.withdraws", "a row cannot withdraw itself")
    return top


def check_confirmation_payload(value: Any) -> PayloadCheck:
    """Checks that `value` (as `json.loads` gives it) is a `levyrail.confirmation.v1` payload with
    exactly its own keys and the forms of ADR-034 §3.3. It does not compare the issuer, the id or
    the bytes."""
    try:
        return PayloadCheck(ok=True, payload=_parse(value))
    except _Bad as bad:
        return PayloadCheck(ok=False, path=bad.path, problem=bad.problem)


def verify_confirmation(
    jws: str,
    jwks: Any,
    *,
    expected_confirmation_id: str,
    expected_issuer: str | None = LEVYRAIL_ISSUER,
) -> ConfirmationVerdict:
    """Verifies one compact JWS of a confirmation (`levyrail.confirmation.v1`, ADR-034 §3.3) with a
    saved JWKS, off-line. The same steps and results as `verify_receipt` (ADR-018 §6), for the
    header type `levyrail-confirmation+jws`: another kind's JWS is `malformed` here at the header,
    and a confirmation's JWS is `malformed` in every other verifier.

    `expected_confirmation_id` is required: a confirmation that is validly signed but has another
    id is `malformed`, never `valid`. `status_not_checked` on the answer is always true. The issuer
    is as in `verify_receipt`.

    It is not tied to the receipt you hold: before you show it beside one, compare `receipt_kind`,
    `receipt_id`, `receipt_version` and `receipt_payload_sha256` (the SHA-256 of the payload bytes
    of that receipt's own verified JWS) with the receipt. A `valid` row may be a withdrawal
    (`withdraws` set), which confirms nothing.

    Untrusted input never raises: each failure is one result. Raises TypeError when
    `expected_confirmation_id` is not a str (the caller's own value), ImportError when the optional
    `cryptography` package is missing (`pip install levyrail[verify]`)."""
    if not isinstance(expected_confirmation_id, str):
        raise TypeError("expected_confirmation_id must be a str")
    v = _verify_jws(
        jws,
        jwks,
        LEVYRAIL_ISSUER if expected_issuer is None else expected_issuer,
        typ=_TYP,
        max_jws=_MAX_CONFIRMATION_JWS,
        check_payload=check_confirmation_payload,
        accept=lambda payload: payload["confirmation_id"] == expected_confirmation_id,
    )
    return ConfirmationVerdict(v.result, v.kid, v.payload, v.untrusted_payload)
