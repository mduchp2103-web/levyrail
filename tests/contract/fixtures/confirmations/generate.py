"""Writes jws.json, the shared vectors of one confirmation's signature (ADR-034 §3.3 and ADR-018 §2
as amended by the signing amendment: the schema `levyrail.confirmation.v1`, header `typ`
`levyrail-confirmation+jws`). Run from the repository root (needs `cryptography`):

    python3 tests/contract/fixtures/confirmations/generate.py
    node_modules/.bin/prettier --write tests/contract/fixtures/confirmations/jws.json

It reuses the TEST KEYS and JWKS of ../signed-receipts/generate_jws.py (fixed public seeds, never a
Levyrail signing key). Ed25519 is deterministic, so the output is reproducible.

Each case gives a compact JWS, the JWKS to use, the issuer and the `confirmation_id` the caller
expects, and the result of `verifyConfirmation` / `verify_confirmation`: the results of ADR-018 §6.
A JWS of another kind is `malformed` at the header, and so is this kind in the other verifiers.
Every answer carries `status_not_checked`: a lone JWS cannot show a later withdrawal.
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

TYP = "levyrail-confirmation+jws"
VERIFICATION_TYP = "levyrail-verification+jws"
CID = "0c3f0a1e-6a0e-4c3e-9a51-6b1d2f6e1c01"
OTHER_CID = "0c3f0a1e-6a0e-4c3e-9a51-6b1d2f6e1c02"
RID = "0a1b2c3d-0000-4000-8000-000000000001"

# Exactly these keys (ADR-034 §3.3). `receipt_version` is the one integer; no name, address or org.
PAYLOAD = {
    "iss": ISSUER,
    "schema": "levyrail.confirmation.v1",
    "confirmation_id": CID,
    "receipt_kind": "action",
    "receipt_id": RID,
    "receipt_version": 2,
    "receipt_payload_sha256": "5e3f9f6f0c1d2b3a4958677685a4b3c2d1e0f9e8d7c6b5a4938271605f4e3d2c",
    "as": "agency",
    "channel": "session",
    "withdraws": None,
    "confirmed_at": "2026-12-25T01:00:00.000Z",
}

DROP = object()


def with_payload(**changes):
    p = copy.deepcopy(PAYLOAD)
    for k, v in changes.items():
        if v is DROP:
            del p[k]
        else:
            p[k] = v
    return jcs(p)


def header(typ=TYP, kid=None, **members):
    return jcs({"alg": "EdDSA", "kid": kid or ACTIVE.kid, "typ": typ, **members})


def sign(key, payload_bytes, header_bytes=None, kid=None):
    if header_bytes is None:
        header_bytes = header(kid=kid or key.kid)
    return key.sign(payload_bytes, header_bytes)


def flip(j, old, new):
    h, p, s = j.split(".")
    raw = jws.base64.urlsafe_b64decode(p + "=" * (-len(p) % 4))
    assert old in raw
    return f"{h}.{b64u(raw.replace(old, new, 1))}.{s}"


def flip_signature(j):
    h, p, sig = j.split(".")
    raw = bytearray(jws.base64.urlsafe_b64decode(sig + "=="))
    raw[0] ^= 1
    return f"{h}.{p}.{b64u(bytes(raw))}"


BYTES = jcs(PAYLOAD)
GOOD = sign(ACTIVE, BYTES)
CLIENT_VERIFICATION = with_payload(
    receipt_kind="verification", receipt_version=1, **{"as": "client", "channel": "email_link"}
)
WITHDRAWAL = with_payload(
    confirmation_id=OTHER_CID, withdraws=CID, confirmed_at="2026-12-25T02:00:00.000Z"
)
ACTION_JWS = jws.GOOD  # an action receipt (levyrail-receipt+jws)
UNDER_ACTION_HEADER = ACTIVE.sign(BYTES)  # this payload, typ levyrail-receipt+jws
UNDER_VERIFICATION_HEADER = sign(ACTIVE, BYTES, header(typ=VERIFICATION_TYP))



def padded(size):
    """The payload with one more key, so that it is exactly `size` bytes long."""
    room = size - len(with_payload(pad=""))
    raw = with_payload(pad="x" * room)
    assert len(raw) == size
    return raw


LONG_ISS = "https://" + ".".join(["a" * 60] * 5)  # 312 characters, of the issuer's form
LONGEST = sign(ACTIVE, padded(16384))
assert len(LONGEST) == 22036

CASES = [
    # the results of the signature and the key, as an action receipt's
    ("valid: an agency confirmation of an action receipt", GOOD, "main", ISSUER, CID, "valid", ACTIVE.kid),
    ("valid: a client confirmation of a verification (version 1)", sign(ACTIVE, CLIENT_VERIFICATION), "main", ISSUER, CID, "valid", ACTIVE.kid),
    ("valid: a withdrawal", sign(ACTIVE, WITHDRAWAL), "main", ISSUER, OTHER_CID, "valid", ACTIVE.kid),
    ("a retired key", sign(RETIRED, BYTES), "main", ISSUER, CID, "valid_key_retired", RETIRED.kid),
    ("a revoked key", sign(REVOKED, BYTES), "main", ISSUER, CID, "key_revoked", REVOKED.kid),
    ("a kid not in the JWKS", sign(UNLISTED, BYTES), "main", ISSUER, CID, "unknown_kid", UNLISTED.kid),
    ("one byte of the payload changed (as)", flip(GOOD, b'"agency"', b'"agencx"'), "main", ISSUER, CID, "invalid_signature", ACTIVE.kid),
    ("one signature bit changed", flip_signature(GOOD), "main", ISSUER, CID, "invalid_signature", ACTIVE.kid),
    ("another issuer in the payload", sign(ACTIVE, with_payload(iss=OTHER)), "main", ISSUER, CID, "wrong_issuer", ACTIVE.kid),
    ("a JWKS that names another issuer", GOOD, "other_issuer", ISSUER, CID, "wrong_issuer", ACTIVE.kid),
    ("the caller expects another issuer", GOOD, "main", OTHER, CID, "wrong_issuer", ACTIVE.kid),
    # the kinds never cross
    ("an action receipt's JWS", ACTION_JWS, "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("this payload under an action receipt's header", UNDER_ACTION_HEADER, "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("this payload under a verification receipt's header", UNDER_VERIFICATION_HEADER, "main", ISSUER, CID, "malformed", ACTIVE.kid),
    # the confirmation the caller asked about
    ("another confirmation", GOOD, "main", ISSUER, OTHER_CID, "malformed", ACTIVE.kid),
    ("another confirmation, signed by a revoked key", sign(REVOKED, BYTES), "main", ISSUER, OTHER_CID, "malformed", REVOKED.kid),
    # the header
    ("typ JWT", sign(ACTIVE, BYTES, header(typ="JWT")), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("an extra header member", sign(ACTIVE, BYTES, header(jku="https://keys.example.com")), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("alg none", f"{b64u(jcs({'alg': 'none', 'kid': ACTIVE.kid, 'typ': TYP}))}.{GOOD.split('.')[1]}.", "main", ISSUER, CID, "malformed", ACTIVE.kid),
    # the payload's form (ADR-034 §3.3)
    ("payload not in RFC 8785 form, equal content", sign(ACTIVE, json.dumps(PAYLOAD).encode()), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("receipt_version written 2.0", sign(ACTIVE, BYTES.replace(b'"receipt_version":2', b'"receipt_version":2.0')), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("an extra key (person)", sign(ACTIVE, with_payload(person="a")), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("a key missing (withdraws), not null", sign(ACTIVE, with_payload(withdraws=DROP)), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("an unknown schema", sign(ACTIVE, with_payload(schema="levyrail.confirmation.v2")), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("receipt_version as a string", sign(ACTIVE, with_payload(receipt_version="2")), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("receipt_version 0", sign(ACTIVE, with_payload(receipt_version=0)), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("receipt_version true", sign(ACTIVE, with_payload(receipt_version=True)), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("receipt_version over 2^53 - 1", sign(ACTIVE, with_payload(receipt_version=2**53)), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("a verification at version 2", sign(ACTIVE, with_payload(receipt_kind="verification")), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("receipt_kind other than action or verification", sign(ACTIVE, with_payload(receipt_kind="recheck")), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("an agency through the link", sign(ACTIVE, with_payload(channel="email_link")), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("a client in a session", sign(ACTIVE, with_payload(**{"as": "client"})), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("a row that withdraws itself", sign(ACTIVE, with_payload(withdraws=CID)), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("an upper-case confirmation_id", sign(ACTIVE, with_payload(confirmation_id=CID.upper())), "main", ISSUER, CID.upper(), "malformed", ACTIVE.kid),
    ("an upper-case hash", sign(ACTIVE, with_payload(receipt_payload_sha256=PAYLOAD["receipt_payload_sha256"].upper())), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("confirmed_at without milliseconds", sign(ACTIVE, with_payload(confirmed_at="2026-12-25T01:00:00Z")), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("an iss with a path", sign(ACTIVE, with_payload(iss=ISSUER + "/v1")), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("a non-ASCII value", sign(ACTIVE, json.dumps({**PAYLOAD, "channel": "séssion"}, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("a duplicate key in the payload", sign(ACTIVE, BYTES[:-1] + b',"withdraws":null}'), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("a byte order mark before the payload", sign(ACTIVE, jws.BOM + BYTES), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("two parts", ".".join(GOOD.split(".")[:2]), "main", ISSUER, CID, "malformed", None),
    # The length cap: the longest JWS is read, so its kid is known; one byte more is refused before
    # the header is read
    ("a payload of exactly 16 KiB, with an extra key", LONGEST, "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("a payload of 16 KiB and one byte", sign(ACTIVE, padded(16385)), "main", ISSUER, CID, "malformed", None),
    # more forms of the payload
    ("an upper-case receipt_id", sign(ACTIVE, with_payload(receipt_id=RID.upper())), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("a receipt_id that is not a UUID", sign(ACTIVE, with_payload(receipt_id="r-1")), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("an upper-case withdraws", sign(ACTIVE, with_payload(withdraws=OTHER_CID.upper())), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("an empty withdraws", sign(ACTIVE, with_payload(withdraws="")), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("a withdraws of false", sign(ACTIVE, with_payload(withdraws=False)), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("an iss of over 267 characters", sign(ACTIVE, with_payload(iss=LONG_ISS)), "main", LONG_ISS, CID, "malformed", ACTIVE.kid),
    ("as other than agency or client", sign(ACTIVE, with_payload(**{"as": "admin", "channel": "email_link"})), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("channel other than session or email_link", sign(ACTIVE, with_payload(**{"as": "client", "channel": "link"})), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    # the client's channel by its longer name (ADR-034 §9); the cases with `email_link` stay
    ("valid: a client through the address the agency registered", sign(ACTIVE, with_payload(**{"as": "client", "channel": "agency_registered_email"})), "main", ISSUER, CID, "valid", ACTIVE.kid),
    ("valid: a client's withdrawal through the address the agency registered", sign(ACTIVE, with_payload(confirmation_id=OTHER_CID, withdraws=CID, **{"as": "client", "channel": "agency_registered_email"})), "main", ISSUER, OTHER_CID, "valid", ACTIVE.kid),
    ("an agency through the address it registered", sign(ACTIVE, with_payload(channel="agency_registered_email")), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("the longer channel in upper case", sign(ACTIVE, with_payload(**{"as": "client", "channel": "Agency_Registered_Email"})), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("a withdrawal, asked for by the id it withdraws", sign(ACTIVE, WITHDRAWAL), "main", ISSUER, CID, "malformed", ACTIVE.kid),
    ("a listed key with alg ES256", GOOD, "alg_es256", ISSUER, CID, "unknown_kid", ACTIVE.kid),
]

doc = {
    "_about": "One confirmation's signature (ADR-034 §3.3, `levyrail.confirmation.v1`, header typ "
    "`levyrail-confirmation+jws`): each case gives a compact JWS, the JWKS to use (from `jwks`), the "
    "issuer and the confirmation_id the caller expects, and the result and the header's kid (null "
    "when the JWS is over the length cap or not three parts). Every answer also carries "
    "status_not_checked. The JWKS are those of ../signed-receipts/jws.json. Every key is a TEST KEY "
    "from a fixed public seed, never a Levyrail signing key. Written by generate.py.",
    "payload": PAYLOAD,
    "jwks": jws.JWKS,
    "cases": [
        {
            "name": n,
            "jws": j,
            "jwks": k,
            "expected_issuer": i,
            "expected_confirmation_id": c,
            "expected": {"result": r, "kid": kid},
        }
        for n, j, k, i, c, r, kid in CASES
    ],
}
names = [c["name"] for c in doc["cases"]]
assert len(names) == len(set(names))
(HERE / "jws.json").write_text(json.dumps(doc, indent=2) + "\n")
