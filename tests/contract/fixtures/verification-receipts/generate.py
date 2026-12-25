"""Writes jws.json, the shared vectors of one verification receipt signature (ADR-032 §3.6, the
schema `levyrail.verification_receipt.v1`). Run from the repository root (needs `cryptography`):

    python3 tests/contract/fixtures/verification-receipts/generate.py
    node_modules/.bin/prettier --write tests/contract/fixtures/verification-receipts/jws.json

It reuses the TEST KEYS and JWKS of ../signed-receipts/generate_jws.py (fixed public seeds, never a
Levyrail signing key; that script rewrites its own jws.json byte for byte the same). Ed25519 is
deterministic, so the output is reproducible.

Each case gives a compact JWS, the JWKS to use, the issuer and the `verification_id` the caller
expects, and the result of `verifyVerificationReceipt` / `verify_verification_receipt`. The results
are those of an action receipt's signature (ADR-018 §6): `valid`, `valid_key_retired`,
`key_revoked`, `unknown_kid`, `invalid_signature`, `wrong_issuer` and `malformed`. A JWS of the
other kind (an action receipt) is `malformed` at the header step, and the action receipt vectors
(../signed-receipts/generate_jws.py) hold the opposite case (a verification receipt's header given
to `verifyReceipt`). `matched_by` is null only when nothing was matched, never for `VERIFIED`.
"""

import copy
import importlib.util
import json
from pathlib import Path

HERE = Path(__file__).parent
_spec = importlib.util.spec_from_file_location(
    "generate_jws", HERE.parent / "signed-receipts" / "generate_jws.py"
)
jws = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(jws)

ACTIVE, RETIRED, REVOKED, UNLISTED = jws.ACTIVE, jws.RETIRED, jws.REVOKED, jws.UNLISTED
ISSUER, OTHER, jcs, b64u = jws.ISSUER, jws.OTHER, jws.jcs, jws.b64u

TYP = "levyrail-verification+jws"
VID = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1b01"
OTHER_VID = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1b02"

# The payload's keys are exactly these (ADR-032 §3.6, as amended: `checks` items are exactly
# `check`, `result` and `checked_at`). Every value is a string or null: this schema has no number.
PAYLOAD = {
    "iss": ISSUER,
    "schema": "levyrail.verification_receipt.v1",
    "verification_id": VID,
    "type": "notion.create_page",
    "provider": "notion",
    "object_sha256": "5e3f9f6f0c1d2b3a4958677685a4b3c2d1e0f9e8d7c6b5a4938271605f4e3d2c",
    "since": "2026-12-24T12:00:00.000Z",
    "since_by": "caller",
    "expected_sha256": "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
    "verdict": "VERIFIED",
    "code": None,
    "checks": [
        {"check": "page_found", "result": "pass", "checked_at": "2026-12-24T12:00:03.120Z"},
        {"check": "title", "result": "pass", "checked_at": "2026-12-24T12:00:03.120Z"},
    ],
    "matched_by": "reported",
    "failed": None,
    "external_sha256": None,
    "duplicate_of": None,
    "rechecks_of": None,
    "tier": "lite",
}


def header(**members):
    return jcs({"alg": "EdDSA", "kid": ACTIVE.kid, "typ": TYP, **members})


def sign(key, payload_bytes, header_bytes=None, kid=None):
    if header_bytes is None:
        header_bytes = jcs({"alg": "EdDSA", "kid": kid or key.kid, "typ": TYP})
    return key.sign(payload_bytes, header_bytes)


def with_payload(**changes):
    p = copy.deepcopy(PAYLOAD)
    for k, v in changes.items():
        if v is DROP:
            del p[k]
        else:
            p[k] = v
    return jcs(p)


DROP = object()
BYTES = jcs(PAYLOAD)
GOOD = sign(ACTIVE, BYTES)
MISMATCH = with_payload(
    verdict="MISMATCH",
    code="title",
    failed="title",
    checks=[
        {"check": "page_found", "result": "pass", "checked_at": "2026-12-24T12:00:03.120Z"},
        {"check": "title", "result": "fail", "checked_at": "2026-12-24T12:00:03.120Z"},
    ],
)
UNVERIFIABLE = with_payload(verdict="UNVERIFIABLE", code="no_credential", checks=[], matched_by=None)
FULL_RECHECK = with_payload(
    tier="full",
    rechecks_of=OTHER_VID,
    external_sha256="0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0",
)
SEARCHED = with_payload(type="shopify.publish_product", provider="shopify", matched_by="search")
CHECK_PASS = {"check": "title", "result": "pass", "checked_at": "2026-12-24T12:00:03.120Z"}
CHECK_EARLY = {"check": "page_found", "result": "pass", "checked_at": "2026-12-24T12:00:03.120Z"}


def flip_verdict(j):
    h, p, s = j.split(".")
    raw = bytearray(jws.base64.urlsafe_b64decode(p + "=" * (-len(p) % 4)))
    i = raw.index(b"VERIFIED")
    raw[i] = ord("X")
    return f"{h}.{b64u(bytes(raw))}.{s}"


def padded(size):
    """A VERIFIED payload of exactly `size` bytes: more checks at the same instant, named so that the
    byte-wise order holds (c00000… before page_found and title)."""
    at = CHECK_PASS["checked_at"]
    items, i = [], 0
    while len(with_payload(checks=items + PAYLOAD["checks"])) < size - 200:
        items.append({"check": f"c{i:05d}", "result": "pass", "checked_at": at})
        i += 1
    short = size - len(with_payload(checks=items + PAYLOAD["checks"]))
    for item in reversed(items):  # grow names (at most 64 characters) to the exact size
        grow = min(short, 64 - len(item["check"]))
        item["check"] += "x" * grow
        short -= grow
    out = with_payload(checks=items + PAYLOAD["checks"])
    assert len(out) == size, (len(out), size)
    return out


def flip_signature(j):
    h, p, sig = j.split(".")
    raw = bytearray(jws.base64.urlsafe_b64decode(sig + "=="))
    raw[0] ^= 1
    return f"{h}.{p}.{b64u(bytes(raw))}"


ACTION_JWS = jws.GOOD  # an action receipt (levyrail-receipt+jws, signed_receipt.v1)
ACTION_PAYLOAD_VERIFICATION_HEADER = sign(ACTIVE, jws.BYTES)
VERIFICATION_PAYLOAD_ACTION_HEADER = ACTIVE.sign(BYTES)  # typ levyrail-receipt+jws

CASES = [
    # the results of the signature and the key, as an action receipt's
    ("valid: an active key", GOOD, "main", ISSUER, VID, "valid", ACTIVE.kid),
    ("valid: MISMATCH with its code and failed", sign(ACTIVE, MISMATCH), "main", ISSUER, VID, "valid", ACTIVE.kid),
    ("valid: UNVERIFIABLE no_credential, no checks, matched_by null", sign(ACTIVE, UNVERIFIABLE), "main", ISSUER, VID, "valid", ACTIVE.kid),
    ("valid: full tier, a re-check, an external hash", sign(ACTIVE, FULL_RECHECK), "main", ISSUER, VID, "valid", ACTIVE.kid),
    ("valid: found by search", sign(ACTIVE, SEARCHED), "main", ISSUER, VID, "valid", ACTIVE.kid),
    ("a retired key", sign(RETIRED, BYTES), "main", ISSUER, VID, "valid_key_retired", RETIRED.kid),
    ("a revoked key", sign(REVOKED, BYTES), "main", ISSUER, VID, "key_revoked", REVOKED.kid),
    ("a kid not in the JWKS", sign(UNLISTED, BYTES), "main", ISSUER, VID, "unknown_kid", UNLISTED.kid),
    ("one byte of the payload changed (the verdict)", flip_verdict(GOOD), "main", ISSUER, VID, "invalid_signature", ACTIVE.kid),
    ("kid swapped to another listed key", sign(ACTIVE, BYTES, kid=RETIRED.kid), "main", ISSUER, VID, "invalid_signature", RETIRED.kid),
    ("another issuer in the payload", sign(ACTIVE, with_payload(iss=OTHER)), "main", ISSUER, VID, "wrong_issuer", ACTIVE.kid),
    ("a JWKS that names another issuer", GOOD, "other_issuer", ISSUER, VID, "wrong_issuer", ACTIVE.kid),
    ("the caller expects another issuer", GOOD, "main", OTHER, VID, "wrong_issuer", ACTIVE.kid),
    # the two kinds never cross (ADR-032 §3.6)
    ("an action receipt's JWS (typ levyrail-receipt+jws)", ACTION_JWS, "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("this payload under an action receipt's header", VERIFICATION_PAYLOAD_ACTION_HEADER, "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("an action receipt's payload under this header", ACTION_PAYLOAD_VERIFICATION_HEADER, "main", ISSUER, VID, "malformed", ACTIVE.kid),
    # the verification the caller asked about
    ("another verification's receipt", sign(ACTIVE, with_payload(verification_id=OTHER_VID)), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    # the header
    ("typ JWT", sign(ACTIVE, BYTES, jcs({"alg": "EdDSA", "kid": ACTIVE.kid, "typ": "JWT"})), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("an extra header member", sign(ACTIVE, BYTES, header(jku="https://keys.example.com")), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a header not in RFC 8785 form", sign(ACTIVE, BYTES, json.dumps({"alg": "EdDSA", "kid": ACTIVE.kid, "typ": TYP}).encode()), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    # the payload's form
    ("payload not in RFC 8785 form, equal content", sign(ACTIVE, json.dumps(PAYLOAD).encode()), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a key v1 does not know (cost)", sign(ACTIVE, with_payload(cost="0")), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a key of an action receipt (execution)", sign(ACTIVE, with_payload(execution={"status": "SUCCEEDED", "closed_at": None})), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a key missing (tier)", sign(ACTIVE, with_payload(tier=DROP)), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a key missing (code), not null", sign(ACTIVE, with_payload(code=DROP)), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("an unknown schema", sign(ACTIVE, with_payload(schema="levyrail.verification_receipt.v2")), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a number anywhere (this schema has none)", sign(ACTIVE, with_payload(tier=1)), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a verdict that is not one of the five", sign(ACTIVE, with_payload(verdict="PASSED")), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("VERIFIED with a code", sign(ACTIVE, with_payload(code="title")), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("MISMATCH with code null", sign(ACTIVE, with_payload(verdict="MISMATCH")), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("since_by other than caller", sign(ACTIVE, with_payload(since_by="levyrail")), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("since without milliseconds", sign(ACTIVE, with_payload(since="2026-12-24T12:00:00Z")), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("an upper-case hash", sign(ACTIVE, with_payload(object_sha256=PAYLOAD["object_sha256"].upper())), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("tier other than lite or full", sign(ACTIVE, with_payload(tier="pro")), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("matched_by other than reported or search", sign(ACTIVE, with_payload(matched_by="guess")), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a check item with an evidence field", sign(ACTIVE, with_payload(checks=[CHECK_EARLY, {**CHECK_PASS, "url": "https://x.example.com"}])), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a check result outside pass, fail, unknown", sign(ACTIVE, with_payload(checks=[{**CHECK_EARLY, "result": "ok"}])), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("checks out of order (check before check)", sign(ACTIVE, with_payload(checks=[CHECK_PASS, CHECK_EARLY])), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a non-ASCII value", sign(ACTIVE, json.dumps({**PAYLOAD, "provider": "notión"}, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a payload over 16 KiB", sign(ACTIVE, with_payload(checks=[{"check": f"c{i:05d}", "result": "pass", "checked_at": "2026-12-24T12:00:03.120Z"} for i in range(300)])), "main", ISSUER, VID, "malformed", None),
    ("two parts", ".".join(GOOD.split(".")[:2]), "main", ISSUER, VID, "malformed", None),
    # The length cap (ADR-032 §3.6): a 16 KiB payload is the longest JWS; one byte more is refused
    # before the header is read
    ("valid: a payload of exactly 16 KiB", sign(ACTIVE, padded(16384)), "main", ISSUER, VID, "valid", ACTIVE.kid),
    ("a payload of 16 KiB and one byte", sign(ACTIVE, padded(16385)), "main", ISSUER, VID, "malformed", None),
    # Review at 50bc1311: more forms and the order of the id check
    ("an iss with a path", sign(ACTIVE, with_payload(iss=ISSUER + "/v1")), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a provider that is not the form", sign(ACTIVE, with_payload(provider="Notion")), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a rechecks_of that is not a UUID", sign(ACTIVE, with_payload(rechecks_of="r-1")), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a payload that is not UTF-8", sign(ACTIVE, BYTES.replace(b'"lite"', b'"lit\xff"')), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("non-ASCII digits in since", sign(ACTIVE, BYTES.replace(b"2026-12-24T12:00:00.000Z", "2026-12-24T12:00:00.00\u0660Z".encode())), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("one signature bit changed", flip_signature(GOOD), "main", ISSUER, VID, "invalid_signature", ACTIVE.kid),
    ("another verification's receipt, from another issuer", sign(ACTIVE, with_payload(verification_id=OTHER_VID, iss=OTHER)), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("another verification's receipt, signed by a revoked key", sign(REVOKED, with_payload(verification_id=OTHER_VID)), "main", ISSUER, VID, "malformed", REVOKED.kid),
    # C13 on 481f562e: the two other verdicts, matched_by null, and more forms
    ("valid: NOT_FOUND page_not_found", sign(ACTIVE, with_payload(verdict="NOT_FOUND", code="page_not_found", failed=None, checks=[{**CHECK_EARLY, "result": "fail"}])), "main", ISSUER, VID, "valid", ACTIVE.kid),
    ("valid: PENDING pending", sign(ACTIVE, with_payload(verdict="PENDING", code="pending", checks=[{**CHECK_EARLY, "result": "unknown"}])), "main", ISSUER, VID, "valid", ACTIVE.kid),
    ("valid: a duplicate of an earlier verification", sign(ACTIVE, with_payload(duplicate_of=OTHER_VID)), "main", ISSUER, VID, "valid", ACTIVE.kid),
    ("VERIFIED with matched_by null", sign(ACTIVE, with_payload(matched_by=None)), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("an expected_sha256 of 63 digits", sign(ACTIVE, with_payload(expected_sha256=PAYLOAD["expected_sha256"][:63])), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("an expected_sha256 that is not hex", sign(ACTIVE, with_payload(expected_sha256="g" * 64)), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a boolean value", sign(ACTIVE, with_payload(failed=True)), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a duplicate_of that is not a UUID", sign(ACTIVE, with_payload(duplicate_of="v-1")), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a check item missing checked_at", sign(ACTIVE, with_payload(checks=[{"check": "page_found", "result": "pass"}])), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a duplicate key in the payload", sign(ACTIVE, BYTES[:-1] + b',"tier":"lite"}'), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a byte order mark before the payload", sign(ACTIVE, jws.BOM + BYTES), "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("alg none", f"{b64u(jcs({'alg': 'none', 'kid': ACTIVE.kid, 'typ': TYP}))}.{GOOD.split('.')[1]}.", "main", ISSUER, VID, "malformed", ACTIVE.kid),
    ("a listed key with alg ES256", GOOD, "alg_es256", ISSUER, VID, "unknown_kid", ACTIVE.kid),
] + [
    (f"a listed key that is not usable ({name})", f"{b64u(jcs({'alg': 'EdDSA', 'kid': jws.SMALL_ORDER_KID, 'typ': TYP}))}.{GOOD.split('.')[1]}.{b64u(jws.IDENTITY + bytes(32))}", name, ISSUER, VID, "unknown_kid", jws.SMALL_ORDER_KID)
    for name in jws.UNUSABLE_KEYS
]

doc = {
    "_about": "One verification receipt signature (ADR-032 §3.6, `levyrail.verification_receipt.v1`, "
    "header typ `levyrail-verification+jws`): each case gives a compact JWS, the JWKS to use (from "
    "`jwks`), the issuer and the verification_id the caller expects, and the result and the header's "
    "kid (null when the JWS is over the length cap or not three parts, or the header is unreadable). The JWKS are those of ../signed-receipts/jws.json. "
    "Every key is a TEST KEY from a fixed public seed, never a Levyrail signing key. Written by "
    "generate.py.",
    "payload": PAYLOAD,
    "jwks": jws.JWKS,
    "cases": [
        {
            "name": n,
            "jws": j,
            "jwks": k,
            "expected_issuer": i,
            "expected_verification_id": v,
            "expected": {"result": r, "kid": kid},
        }
        for n, j, k, i, v, r, kid in CASES
    ],
}
names = [c["name"] for c in doc["cases"]]
assert len(names) == len(set(names))
(HERE / "jws.json").write_text(json.dumps(doc, indent=2) + "\n")
