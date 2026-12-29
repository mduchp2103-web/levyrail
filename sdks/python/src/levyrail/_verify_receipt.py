"""Off-line verification of one Levyrail receipt signature (ADR-018 §6): a compact JWS checked with
Ed25519 against a JWKS the caller holds, for an action's receipt (`verify_receipt`) and for a
verification's (`verify_verification_receipt`, ADR-032 §3.6). The same steps, in the same order and
with the same results, as the TypeScript SDK (packages/sdk-ts/src/receipt/verify.ts and
verification.ts), which the shared vectors of tests/contract/fixtures/signed-receipts/jws.json and
tests/contract/fixtures/verification-receipts/jws.json hold together. No network. The Ed25519 check
needs the optional `cryptography` package (`pip install "levyrail[verify]"`), imported only when
called."""

from __future__ import annotations

import base64
import json
import re
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal

from levyrail._canonical import canonical_bytes
from levyrail._receipt_payload import PayloadCheck, check_signed_receipt_payload
from levyrail._rfc3339 import _rfc3339_ms
from levyrail._verification_payload import check_verification_receipt_payload

#: The production API origin: the issuer a verifier expects unless told otherwise (ADR-018 §6).
LEVYRAIL_ISSUER = "https://api.levyrail.com"

#: The result for one JWS (ADR-018 §6 "Results").
SignatureResult = Literal[
    "valid",
    "valid_key_retired",
    "key_revoked",
    "unknown_kid",
    "invalid_signature",
    "malformed",
    "wrong_issuer",
]


@dataclass(frozen=True)
class SignatureVerdict:
    """The result for one JWS, the header's `kid` once the header is readable, the signed `payload`
    (only for `valid` and `valid_key_retired`) and, for `key_revoked` and `wrong_issuer`, the
    `untrusted_payload`: what the JWS says, which no UI may show as signed."""

    result: SignatureResult
    kid: str | None
    payload: dict[str, Any] | None = None
    untrusted_payload: dict[str, Any] | None = None


_TYP = "levyrail-receipt+jws"
_KID = re.compile(r"lr-[0-9]{4}(0[1-9]|1[0-2])-[0-9a-f]{8}")
#: The cap of an action receipt's JWS (`CompactJws`): a 16 KiB payload with a 71-byte header and a
#: 64-byte signature in base64url (95 + 1 + 21846 + 1 + 86 characters). Each kind has its own: a
#: verification's header is 5 bytes longer (`_MAX_VERIFICATION_JWS`).
_MAX_JWS = 22029
_MAX_VERIFICATION_JWS = 22036
_B64URL = re.compile(r"[A-Za-z0-9_-]*")

_P = 2**255 - 19
_L = 2**252 + 27742317777372353535851937790883648493
#: The eight points of small order, in their canonical encodings (the others are refused by
#: `_canonical_point`). A key among them verifies forged signatures on some engines and not on
#: others, so it is absent.
_SMALL_ORDER = frozenset(
    bytes.fromhex(h)
    for h in (
        "0100000000000000000000000000000000000000000000000000000000000000",
        "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
        "0000000000000000000000000000000000000000000000000000000000000000",
        "0000000000000000000000000000000000000000000000000000000000000080",
        "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
        "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
        "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
        "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
    )
)

#: Checks an Ed25519 signature (signature, data) with a key that is already loaded.
_Verifier = Callable[[bytes, bytes], bool]
#: Loads a raw 32-byte public key, or gives None when the engine refuses it.
_Loader = Callable[[bytes], "_Verifier | None"]


def _load_ed25519() -> _Loader:
    """The Ed25519 part of `cryptography`, imported on the first call so the base package keeps no
    dependency."""
    try:
        from cryptography.exceptions import InvalidSignature
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    except ImportError as e:
        raise ImportError(
            "the Levyrail receipt verifiers need the cryptography package: "
            'pip install "levyrail[verify]" (from a checkout: pip install "./sdks/python[verify]")'
        ) from e

    def load(raw: bytes) -> _Verifier | None:
        try:
            key = Ed25519PublicKey.from_public_bytes(raw)
        except ValueError:
            # An engine that checks the point refuses an off-curve `x`: the key is not usable.
            return None

        def verify(signature: bytes, data: bytes) -> bool:
            try:
                key.verify(signature, data)
            except InvalidSignature:
                return False
            return True

        return verify

    return load


def _from_base64url(s: str) -> bytes | None:
    """Canonical base64url without padding (RFC 7515 §2), or None: no other character, no padding,
    and no non-zero trailing bits, so every byte string has exactly one accepted spelling."""
    if not _B64URL.fullmatch(s) or len(s) % 4 == 1:
        return None
    # The pattern and the length above leave nothing for the decoder to refuse.
    out = base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
    return out if base64.urlsafe_b64encode(out).rstrip(b"=").decode("ascii") == s else None


def _canonical_point(b: bytes) -> bool:
    """A canonical point encoding (RFC 8032 §5.1.3): y below p, and no sign bit where x is 0, which
    is the case for y = 1 and y = p - 1 only."""
    n = int.from_bytes(b, "little")
    y = n & ((1 << 255) - 1)
    sign = n >> 255
    return y < _P and not (sign == 1 and y in (1, _P - 1))


def _status_of(k: dict[str, Any]) -> Literal["active", "retired", "revoked"]:
    """The key's status, from the timestamps as well (ADR-018 §5): a time set wins over the label,
    and a status this library does not know counts as revoked (ADR-018 §6 "Keys")."""
    status = k.get("status")
    if k.get("revoked_at") is not None or status not in ("active", "retired"):
        return "revoked"
    return "retired" if k.get("retired_at") is not None or status == "retired" else "active"


#: How far the reader's clock may be behind the issuer's: a new key signs from its first second.
_CLOCK_SKEW_MS = 300_000


def _activated(k: dict[str, Any]) -> bool:
    """False while a key is only announced (ADR-018a §2.6): nothing signed with it is Levyrail's
    before its `activated_at`. By the reader's clock, never by a time in the payload, which whoever
    signed chose. A set that names no time is taken as it is; a time out of form is never
    reached."""
    at = k.get("activated_at")
    if at is None:
        return True
    ms = _rfc3339_ms(at)
    return ms is not None and time.time_ns() // 1_000_000 + _CLOCK_SKEW_MS >= ms


def _find_key(
    jwks: Any, kid: str, load: _Loader
) -> tuple[_Verifier, Literal["active", "retired", "revoked"]] | None:
    """The listed key with this `kid`, if it is active by now (or revoked) and has exactly the
    Ed25519 shape of ADR-018 §5; any other is treated as absent, never tried."""
    keys = jwks.get("keys") if isinstance(jwks, dict) else None
    if not isinstance(keys, list):
        return None
    matches = [k for k in keys if isinstance(k, dict) and k.get("kid") == kid]
    if len(matches) != 1:
        return None
    k = matches[0]
    if k.get("kty") != "OKP" or k.get("crv") != "Ed25519" or k.get("alg") != "EdDSA":
        return None
    # A public signing key, as published: no private member, and no other use named for it.
    if "d" in k or ("use" in k and k["use"] != "sig"):
        return None
    if "key_ops" in k and k["key_ops"] != ["verify"]:
        return None
    status = _status_of(k)
    # A revoked key stays `key_revoked`, one revoked before its time too: that says more.
    if status != "revoked" and not _activated(k):
        return None
    x_text = k.get("x")
    # 43 characters before decoding, so an oversized `x` costs nothing.
    if not isinstance(x_text, str) or len(x_text) != 43:
        return None
    x = _from_base64url(x_text)
    if x is None or len(x) != 32 or not _canonical_point(x) or x in _SMALL_ORDER:
        return None
    verify = load(x)
    return None if verify is None else (verify, status)


def _ed25519(verify: _Verifier, signature: bytes, data: bytes) -> bool:
    """Ed25519 over the received bytes, RFC 8032 strict: `S` < `L` and a canonical `R`."""
    if len(signature) != 64 or not _canonical_point(signature[:32]):
        return False
    if int.from_bytes(signature[32:], "little") >= _L:
        return False
    return verify(signature, data)


def _refuse_constant(name: str) -> Any:
    raise ValueError(f"{name} is not JSON")


def _json(b: bytes, parse_int: Callable[[str], Any] | None = None) -> Any:
    """UTF-8 JSON as JSON.parse reads it, or raises ValueError: a byte order mark stays in the text
    and is refused, and NaN and Infinity are not JSON."""
    return json.loads(b.decode("utf-8"), parse_int=parse_int, parse_constant=_refuse_constant)


def _verify_jws(
    jws: str,
    jwks: Any,
    issuer: str,
    *,
    typ: str,
    max_jws: int,
    check_payload: Callable[[Any], PayloadCheck],
    accept: Callable[[dict[str, Any]], bool],
) -> SignatureVerdict:
    """The steps of ADR-018 §6 for one kind of receipt: `typ` is the header's exact type, `max_jws`
    the longest JWS of that kind (a longer one is `malformed` before its header is read),
    `check_payload` the closed form of that kind's payload, and `accept` the comparison with what
    the caller expects: for a verification, its own id (always true for an action receipt). A
    payload that fails it is `malformed`, as an unknown schema."""
    load = _load_ed25519()
    if not isinstance(jws, str) or len(jws) > max_jws:
        return SignatureVerdict("malformed", None)
    parts = jws.split(".")
    if len(parts) != 3:
        return SignatureVerdict("malformed", None)
    h, p, s = parts
    header_bytes = _from_base64url(h)
    payload_bytes = _from_base64url(p)
    signature = _from_base64url(s)
    if header_bytes is None or payload_bytes is None or signature is None:
        return SignatureVerdict("malformed", None)

    # The header is exactly the RFC 8785 form of {alg, kid, typ}: no `crit`, `b64`, `jku` or other.
    try:
        # Numbers as floats, as JSON.parse reads them: only `kid` is used and the exact bytes are
        # checked next, so a long integer member must not hit Python's int digit limit.
        header = _json(header_bytes, parse_int=float)
    except (ValueError, RecursionError):
        return SignatureVerdict("malformed", None)
    kid = header.get("kid") if isinstance(header, dict) else None
    if not isinstance(kid, str) or not _KID.fullmatch(kid):
        return SignatureVerdict("malformed", None)
    if header_bytes != canonical_bytes({"alg": "EdDSA", "kid": kid, "typ": typ}):
        return SignatureVerdict("malformed", kid)

    key = _find_key(jwks, kid, load)
    if key is None:
        return SignatureVerdict("unknown_kid", kid)
    verify, status = key

    if not _ed25519(verify, signature, f"{h}.{p}".encode("ascii")):
        return SignatureVerdict("invalid_signature", kid)

    # Equal content in another form is `malformed`: Levyrail never signs bytes that are not RFC 8785
    # (ADR-018 §6, C4 (b)). This also refuses a duplicate key, which json.loads would merge.
    try:
        value = _json(payload_bytes)
    except (ValueError, RecursionError):
        return SignatureVerdict("malformed", kid)
    checked = check_payload(value)
    # A payload that passed the check holds only ASCII strings and bounded numbers, so it always
    # has an RFC 8785 form.
    if checked.payload is None or payload_bytes != canonical_bytes(value):
        return SignatureVerdict("malformed", kid)
    payload = checked.payload
    if not accept(payload):
        return SignatureVerdict("malformed", kid)

    if payload["iss"] != issuer or jwks.get("issuer") != issuer:
        return SignatureVerdict("wrong_issuer", kid, untrusted_payload=payload)

    if status == "active":
        return SignatureVerdict("valid", kid, payload=payload)
    if status == "retired":
        return SignatureVerdict("valid_key_retired", kid, payload=payload)
    return SignatureVerdict("key_revoked", kid, untrusted_payload=payload)


def verify_receipt(
    jws: str, jwks: Any, *, expected_issuer: str | None = LEVYRAIL_ISSUER
) -> SignatureVerdict:
    """Verifies one compact JWS of a Levyrail receipt (ADR-018 §6) with a saved JWKS, off-line. The
    steps: parse the compact form and the exact header, find the `kid`, check the Ed25519 signature,
    parse the payload and require it to be in RFC 8785 form, check the issuer (both the JWKS's
    `issuer` and the payload's `iss` must equal `expected_issuer`; None means `LEVYRAIL_ISSUER`, as
    null does in the TypeScript SDK), apply the key's status.

    Untrusted input never raises: each failure is one result. Raises ImportError when the optional
    `cryptography` package is missing (`pip install "levyrail[verify]"`), and lets through
    `cryptography.exceptions.UnsupportedAlgorithm` when its OpenSSL has no Ed25519, as the
    TypeScript SDK rethrows `NotSupportedError`: neither is a property of the input.

    On Python before 3.12, `kid` may be None for a header nested beyond about 1000 levels (the
    parser's recursion limit); the result is `malformed` either way."""
    return _verify_jws(
        jws,
        jwks,
        LEVYRAIL_ISSUER if expected_issuer is None else expected_issuer,
        typ=_TYP,
        max_jws=_MAX_JWS,
        check_payload=check_signed_receipt_payload,
        accept=lambda _: True,
    )


_VERIFICATION_TYP = "levyrail-verification+jws"


def verify_verification_receipt(
    jws: str,
    jwks: Any,
    *,
    expected_verification_id: str,
    expected_issuer: str | None = LEVYRAIL_ISSUER,
) -> SignatureVerdict:
    """Verifies one compact JWS of a Levyrail verification receipt (ADR-032 §3.6,
    `levyrail.verification_receipt.v1`) with a saved JWKS, off-line. The same steps and results as
    `verify_receipt` (ADR-018 §6), for the header type `levyrail-verification+jws`: an action
    receipt's JWS is `malformed` here at the header, before any payload is read, and a verification
    receipt's JWS is `malformed` in `verify_receipt`. The two kinds have two entry points, never one
    call that takes both.

    `expected_verification_id` is required: it is the id the caller asked about, and a receipt that
    is validly signed but for another verification is `malformed`, never `valid`. The issuer is as
    in `verify_receipt`.

    Untrusted input never raises: each failure is one result. Raises TypeError when
    `expected_verification_id` is not a str (it is the caller's own value, not untrusted input),
    ImportError when the optional `cryptography` package is missing (`pip install
    "levyrail[verify]"`), and lets through `cryptography.exceptions.UnsupportedAlgorithm` when its
    OpenSSL has no Ed25519, as `verify_receipt` does. On Python before 3.12, `kid` may be None for a
    header nested beyond about 1000 levels; the result is `malformed` either way."""
    if not isinstance(expected_verification_id, str):
        # The id is the caller's own, not untrusted input: a `uuid.UUID` or a missing column is a
        # mistake to raise, as the TypeScript SDK does, not a receipt to call malformed.
        raise TypeError("expected_verification_id must be a str")
    return _verify_jws(
        jws,
        jwks,
        LEVYRAIL_ISSUER if expected_issuer is None else expected_issuer,
        typ=_VERIFICATION_TYP,
        max_jws=_MAX_VERIFICATION_JWS,
        check_payload=check_verification_receipt_payload,
        accept=lambda payload: payload["verification_id"] == expected_verification_id,
    )
