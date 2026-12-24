"""Writes jws.json, the shared vectors of one receipt signature (ADR-018 §6 "Shared test vectors").
Run from the repository root (needs the `cryptography` package):

    python3 tests/contract/fixtures/signed-receipts/generate_jws.py

Every key here is a TEST KEY made for these vectors from a fixed, public seed. None is, or was ever,
a Levyrail signing key. Ed25519 signatures are deterministic, so the output is reproducible.
"""

import base64
import copy
import hashlib
import json
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

HERE = Path(__file__).parent
ISSUER = "https://api.levyrail.com"
OTHER = "https://api.other-issuer.com"
L = 2**252 + 27742317777372353535851937790883648493


def b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def jcs(v) -> bytes:
    # Equal to RFC 8785 for the ASCII-only strings and small integers used here.
    text = json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    assert text.isascii()
    return text.encode()


class TestKey:
    def __init__(self, label: str):
        seed = hashlib.sha256(f"levyrail TEST KEY, not for production: {label}".encode()).digest()
        self.private = Ed25519PrivateKey.from_private_bytes(seed)
        self.public = self.private.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        self.kid = "lr-202612-" + hashlib.sha256(self.public).hexdigest()[:8]

    def jwk(self, status: str, **override):
        times = {
            "created_at": "2026-12-01T00:00:00.000Z",
            "activated_at": "2026-12-02T00:00:00.000Z",
            "retired_at": None,
            "revoked_at": None,
            "untrusted_from": None,
        }
        if status == "retired":
            times["retired_at"] = "2026-12-20T00:00:00.000Z"
        if status == "revoked":
            times["revoked_at"] = "2026-12-20T00:00:00.000Z"
            times["untrusted_from"] = "2026-12-10T00:00:00.000Z"
        jwk = {"kty": "OKP", "crv": "Ed25519", "alg": "EdDSA", "use": "sig", "kid": self.kid}
        jwk.update(x=b64u(self.public), status=status, **times)
        jwk.update(override)
        return jwk

    def sign(self, payload_bytes: bytes, header_bytes: bytes | None = None, kid: str | None = None):
        if header_bytes is None:
            header_bytes = jcs({"alg": "EdDSA", "kid": kid or self.kid, "typ": "levyrail-receipt+jws"})
        signing_input = f"{b64u(header_bytes)}.{b64u(payload_bytes)}".encode()
        return f"{signing_input.decode()}.{b64u(self.private.sign(signing_input))}"


ACTIVE, RETIRED, REVOKED, ODD, UNLISTED, WRONG_KTY, WRONG_CRV = (
    TestKey(n) for n in ("active", "retired", "revoked", "odd-status", "unlisted", "wrong-kty", "wrong-crv")
)
KEYS = [
    ACTIVE.jwk("active"),
    RETIRED.jwk("retired"),
    REVOKED.jwk("revoked"),
    ODD.jwk("compromised"),
    WRONG_KTY.jwk("active", kty="EC"),
    WRONG_CRV.jwk("active", crv="X25519"),
]
SMALL_ORDER_KID = "lr-202612-00000000"
ORDER_8 = bytes.fromhex("26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05")
IDENTITY = bytes.fromhex("01" + "00" * 31)


def set_unused_bit(text: str) -> str:
    # The last base64url character of 32 or 64 bytes has unused low bits; setting one keeps the bytes.
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    last = alphabet.index(text[-1])
    assert last & 0x01 == 0
    return text[:-1] + alphabet[last | 0x01]


def small_order_key(x: bytes):
    return {**ACTIVE.jwk("active"), "kid": SMALL_ORDER_KID, "x": b64u(x)}


def bare_status(**changes):
    jwk = ACTIVE.jwk("active")
    for k, v in changes.items():
        if v is None and k == "status":
            del jwk["status"]
        else:
            jwk[k] = v
    return jwk


def main_with(active):
    return {"issuer": ISSUER, "keys": [active] + KEYS[1:]}


JWKS = {
    "main": {"issuer": ISSUER, "keys": KEYS},
    "other_issuer": {"issuer": OTHER, "keys": KEYS},
    "no_issuer": {"keys": KEYS},
    "kid_listed_twice": {"issuer": ISSUER, "keys": KEYS + [ACTIVE.jwk("active")]},
    "alg_es256": main_with(ACTIVE.jwk("active", alg="ES256")),
    "x_of_31_bytes": main_with(ACTIVE.jwk("active", x=b64u(ACTIVE.public[:31]))),
    "x_not_canonical_base64url": main_with(ACTIVE.jwk("active", x=set_unused_bit(b64u(ACTIVE.public)))),
    "no_status": main_with(bare_status(status=None)),
    "active_with_revoked_at": main_with(bare_status(revoked_at="2026-12-20T00:00:00.000Z")),
    "active_with_retired_at": main_with(bare_status(retired_at="2026-12-20T00:00:00.000Z")),
}
# Every small-order point (the eight canonical encodings) and the non-canonical key encodings: each
# is absent, whatever an engine would make of it.
UNUSABLE_KEYS = {
    "small_order_identity": IDENTITY,
    "small_order_2": bytes.fromhex("ec" + "ff" * 30 + "7f"),
    "small_order_4a": bytes(32),
    "small_order_4b": bytes(31) + b"\x80",
    "small_order_8": ORDER_8,
    "small_order_8b": ORDER_8[:31] + b"\x85",
    "small_order_8c": bytes.fromhex("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a"),
    "small_order_8d": bytes.fromhex("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa"),
    "key_y_equal_p": (2**255 - 19).to_bytes(32, "little"),
    "key_identity_with_sign_bit": IDENTITY[:31] + b"\x80",
    "key_order_2_with_sign_bit": bytes.fromhex("ec" + "ff" * 31),
    "key_y_equal_p_plus_1": bytes.fromhex("ee" + "ff" * 30 + "7f"),
    "key_y_equal_p_with_sign_bit": bytes.fromhex("ed" + "ff" * 31),
}
for name, x in UNUSABLE_KEYS.items():
    JWKS[name] = {"issuer": ISSUER, "keys": [small_order_key(x)]}

PAYLOAD = {
    "iss": ISSUER,
    "schema": "levyrail.signed_receipt.v1",
    "action_id": "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1a01",
    "receipt_version": 1,
    "type": "cms.publish_post",
    "snapshot": {"hash": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"},
    "target": {"host": "shop-a.example.com"},
    "execution": {"status": "SUCCEEDED", "closed_at": "2026-12-16T14:00:00.000Z"},
    "verification": {
        "status": "VERIFIED",
        "evidence_level": "verified",
        "checks": [{"check": "post_status", "result": "pass", "checked_at": "2026-12-16T14:00:05.120Z"}],
    },
}
BYTES = jcs(PAYLOAD)
GOOD = ACTIVE.sign(BYTES)


def header(**members):
    return jcs({"alg": "EdDSA", "kid": ACTIVE.kid, "typ": "levyrail-receipt+jws", **members})


def flip_payload_byte(jws: str) -> str:
    h, p, s = jws.split(".")
    raw = bytearray(base64.urlsafe_b64decode(p + "=" * (-len(p) % 4)))
    i = raw.index(b"SUCCEEDED")
    raw[i] = ord("X")
    return f"{h}.{b64u(bytes(raw))}.{s}"


def change_signature(jws: str, change) -> str:
    h, p, s = jws.split(".")
    sig = bytearray(base64.urlsafe_b64decode(s + "=" * 2))
    change(sig)
    return f"{h}.{p}.{b64u(bytes(sig))}"


def flip_r(sig):
    sig[0] ^= 0x01


def s_plus_l(sig):
    s = int.from_bytes(sig[32:], "little") + L
    assert s < 2**256
    sig[32:] = s.to_bytes(32, "little")


def with_payload(**changes):
    p = copy.deepcopy(PAYLOAD)
    p.update(changes)
    return jcs(p)


def noncanonical_last_char(jws: str) -> str:
    # 64 bytes in base64url leave 4 unused bits in the last character; setting one keeps the bytes.
    h, p, s = jws.split(".")
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    last = alphabet.index(s[-1])
    assert last & 0x0F == 0
    return f"{h}.{p}.{s[:-1]}{alphabet[last | 0x01]}"


h, p, s = GOOD.split(".")
SIG = base64.urlsafe_b64decode(s + "==")
P = 2**255 - 19
# R the identity and S = 0: a lax engine accepts it for the identity key (and its non-canonical
# spelling with the sign bit), whatever the message; for the other small-order keys it may or may
# not. Every one of these keys must be absent, so the expected result is unknown_kid for all.
SMALL_ORDER_HEADER = jcs({"alg": "EdDSA", "kid": SMALL_ORDER_KID, "typ": "levyrail-receipt+jws"})
FORGED = f"{b64u(SMALL_ORDER_HEADER)}.{p}.{b64u(IDENTITY + bytes(32))}"
BOM = b"\xef\xbb\xbf"
# An integer member longer than Python's default int digit limit (4300): the header is still JSON
# with a readable kid, so the kid is given, whatever a parser makes of the number.
LONG_INT_HEADER = header()[:-1] + b',"x":' + b"1" * 4301 + b"}"
CASES = [
    ("valid: an active key", GOOD, "main", ISSUER, "valid", ACTIVE.kid),
    ("a retired key", RETIRED.sign(BYTES), "main", ISSUER, "valid_key_retired", RETIRED.kid),
    ("a revoked key", REVOKED.sign(BYTES), "main", ISSUER, "key_revoked", REVOKED.kid),
    ("a key status the library does not know counts as revoked", ODD.sign(BYTES), "main", ISSUER, "key_revoked", ODD.kid),
    ("a kid not in the JWKS", UNLISTED.sign(BYTES), "main", ISSUER, "unknown_kid", UNLISTED.kid),
    ("a listed key with kty EC", WRONG_KTY.sign(BYTES), "main", ISSUER, "unknown_kid", WRONG_KTY.kid),
    ("a listed key with crv X25519", WRONG_CRV.sign(BYTES), "main", ISSUER, "unknown_kid", WRONG_CRV.kid),
    ("one byte of the payload changed", flip_payload_byte(GOOD), "main", ISSUER, "invalid_signature", ACTIVE.kid),
    ("one byte of the signature changed", change_signature(GOOD, flip_r), "main", ISSUER, "invalid_signature", ACTIVE.kid),
    ("S + L instead of S (RFC 8032 strict)", change_signature(GOOD, s_plus_l), "main", ISSUER, "invalid_signature", ACTIVE.kid),
    ("kid swapped to another listed key", ACTIVE.sign(BYTES, kid=RETIRED.kid), "main", ISSUER, "invalid_signature", RETIRED.kid),
    ("payload not in RFC 8785 form, equal content", ACTIVE.sign(json.dumps(PAYLOAD).encode()), "main", ISSUER, "malformed", ACTIVE.kid),
    ("a duplicate key in the payload", ACTIVE.sign(BYTES[:-1] + b',"type":"cms.publish_post"}'), "main", ISSUER, "malformed", ACTIVE.kid),
    ("a payload with a key v1 does not know", ACTIVE.sign(with_payload(cost="1")), "main", ISSUER, "malformed", ACTIVE.kid),
    ("an extra header member jku", ACTIVE.sign(BYTES, header(jku="https://keys.example.com")), "main", ISSUER, "malformed", ACTIVE.kid),
    ("an extra header member crit", ACTIVE.sign(BYTES, header(crit=["b64"], b64=False)), "main", ISSUER, "malformed", ACTIVE.kid),
    ("a header not in RFC 8785 form", ACTIVE.sign(BYTES, json.dumps({"alg": "EdDSA", "kid": ACTIVE.kid, "typ": "levyrail-receipt+jws"}).encode()), "main", ISSUER, "malformed", ACTIVE.kid),
    ("typ JWT", ACTIVE.sign(BYTES, jcs({"alg": "EdDSA", "kid": ACTIVE.kid, "typ": "JWT"})), "main", ISSUER, "malformed", ACTIVE.kid),
    # ADR-032 §3.6: a verification receipt's header is never an action receipt's (both kinds' vectors)
    ("typ levyrail-verification+jws (a verification receipt)", ACTIVE.sign(BYTES, jcs({"alg": "EdDSA", "kid": ACTIVE.kid, "typ": "levyrail-verification+jws"})), "main", ISSUER, "malformed", ACTIVE.kid),
    ("alg none", f"{b64u(jcs({'alg': 'none', 'kid': ACTIVE.kid, 'typ': 'levyrail-receipt+jws'}))}.{p}.", "main", ISSUER, "malformed", ACTIVE.kid),
    ("alg HS256", ACTIVE.sign(BYTES, jcs({"alg": "HS256", "kid": ACTIVE.kid, "typ": "levyrail-receipt+jws"})), "main", ISSUER, "malformed", ACTIVE.kid),
    ("four parts", GOOD + "." + s, "main", ISSUER, "malformed", None),
    ("non-canonical base64url (unused bits set)", noncanonical_last_char(GOOD), "main", ISSUER, "malformed", None),
    ("base64url with padding", GOOD + "==", "main", ISSUER, "malformed", None),
    ("another issuer in the payload", ACTIVE.sign(with_payload(iss=OTHER)), "main", ISSUER, "wrong_issuer", ACTIVE.kid),
    ("a JWKS that names another issuer", GOOD, "other_issuer", ISSUER, "wrong_issuer", ACTIVE.kid),
    ("the caller expects another issuer", GOOD, "main", OTHER, "wrong_issuer", ACTIVE.kid),
    ("a JWKS without issuer", GOOD, "no_issuer", ISSUER, "wrong_issuer", ACTIVE.kid),
    ("a byte order mark before the payload", ACTIVE.sign(BOM + BYTES), "main", ISSUER, "malformed", ACTIVE.kid),
    ("a byte order mark before the header", ACTIVE.sign(BYTES, BOM + header()), "main", ISSUER, "malformed", None),
    ("a payload that is not UTF-8", ACTIVE.sign(b"\xff" + BYTES), "main", ISSUER, "malformed", ACTIVE.kid),
    ("a payload of an unknown schema", ACTIVE.sign(with_payload(schema="levyrail.signed_receipt.v9")), "main", ISSUER, "malformed", ACTIVE.kid),
    ("two parts", f"{h}.{p}", "main", ISSUER, "malformed", None),
    ("a signature of 63 bytes", f"{h}.{p}.{b64u(SIG[:63])}", "main", ISSUER, "invalid_signature", ACTIVE.kid),
    ("an empty signature", f"{h}.{p}.", "main", ISSUER, "invalid_signature", ACTIVE.kid),
    ("R with y = p (not canonical)", f"{h}.{p}.{b64u(P.to_bytes(32, 'little') + SIG[32:])}", "main", ISSUER, "invalid_signature", ACTIVE.kid),
    ("R the identity with the sign bit set (not canonical)", f"{h}.{p}.{b64u(IDENTITY[:31] + bytes([0x80]) + SIG[32:])}", "main", ISSUER, "invalid_signature", ACTIVE.kid),
    ("a kid listed twice", GOOD, "kid_listed_twice", ISSUER, "unknown_kid", ACTIVE.kid),
    ("a listed key with alg ES256", GOOD, "alg_es256", ISSUER, "unknown_kid", ACTIVE.kid),
    ("a listed key whose x is 31 bytes", GOOD, "x_of_31_bytes", ISSUER, "unknown_kid", ACTIVE.kid),
    ("a listed key whose x is not canonical base64url", GOOD, "x_not_canonical_base64url", ISSUER, "unknown_kid", ACTIVE.kid),
    ("a key without status counts as revoked", GOOD, "no_status", ISSUER, "key_revoked", ACTIVE.kid),
    ("status active with revoked_at set is revoked", GOOD, "active_with_revoked_at", ISSUER, "key_revoked", ACTIVE.kid),
    ("status active with retired_at set is retired", GOOD, "active_with_retired_at", ISSUER, "valid_key_retired", ACTIVE.kid),
    ("a header member that is an integer of 4301 digits", ACTIVE.sign(BYTES, LONG_INT_HEADER), "main", ISSUER, "malformed", ACTIVE.kid),
] + [
    (f"a listed key that is not usable ({name})", FORGED, name, ISSUER, "unknown_kid", SMALL_ORDER_KID)
    for name in UNUSABLE_KEYS
]

doc = {
    "_about": "One receipt signature (ADR-018 §6): each case gives a compact JWS, the JWKS to use (from "
    "`jwks`), the issuer the caller expects, and the result and the header's kid. The kid is null "
    "when the JWS is not three parts of canonical base64url, or the header is not JSON with a kid of "
    "the kid form. Every key is a TEST KEY from a fixed public seed, never a Levyrail signing key. "
    "Written by generate_jws.py.",
    "jwks": JWKS,
    "cases": [
        {"name": n, "jws": j, "jwks": k, "expected_issuer": i, "expected": {"result": r, "kid": kid}}
        for n, j, k, i, r, kid in CASES
    ],
}
(HERE / "jws.json").write_text(json.dumps(doc, indent=2) + "\n")
