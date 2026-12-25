"""Writes timestamps.json, the shared vectors of an anchor entry's `timestamp` (ADR-035 §3.4). Run
from the repository root (standard library only):

    python3 -B tests/contract/fixtures/receipt-anchors/generate_timestamps.py
    node_modules/.bin/prettier --write tests/contract/fixtures/receipt-anchors/timestamps.json

The key is optional in every kind of entry and is Levyrail's statement, outside every signature: a
well-formed one, whatever it says, changes no result, and any other form makes the entry
`malformed`. The JWSs are unsigned TEST values, since an anchor proof checks no signature. Salts
and paths come from a fixed public seed.
"""

import base64
import hashlib
import json
from pathlib import Path

HERE = Path(__file__).parent
KID = "lr-202612-aabbccdd"
CID = "5b0a4c3e-1f6d-4a8e-9c27-3d1e8f0a6b42"
INDEX = 5
CASES = []


def det(label: str) -> bytes:
    return hashlib.sha256(f"levyrail timestamp TEST vector: {label}".encode()).digest()


def b64(x: object) -> str:
    raw = json.dumps(x, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def jws_of(kind: str) -> str:
    header = {"alg": "EdDSA", "kid": KID, "typ": f"levyrail-{kind}+jws"}
    return f"{b64(header)}.{b64({'confirmation_id': CID, 'receipt_version': 1})}.{'A' * 86}"


def entry_of(kind: str, jws: str) -> dict:
    """An entry whose root is the one the leaf and the path give (RFC 9162 §2.1.3.2)."""
    salt = det(f"{kind} salt")
    path = [det(f"{kind} path {i}") for i in range(4)]
    root, index = hashlib.sha256(b"\x00" + salt + jws.encode("ascii")).digest(), INDEX
    for p in path:
        pair = p + root if index % 2 else root + p
        root, index = hashlib.sha256(b"\x01" + pair).digest(), index // 2
    labels = {
        "receipt": {"receipt_version": 1, "kid": KID},
        "verification": {"kid": KID},
        "confirmation": {"confirmation_id": CID, "kid": KID},
    }[kind]
    chain = {"chain": "eip155:84532", "tx": None, "status": "pending", "block": None}
    return {
        "schema": f"levyrail.{kind}_anchor.v1",
        **labels,
        "period": "2026-12-24",
        "tree_size": 16,
        "leaf_index": INDEX,
        "salt": salt.hex(),
        "path": [p.hex() for p in path],
        "root": root.hex(),
        "chains": [{**chain, "block_time": None}],
    }


ENTRIES = {}
for k in ("receipt", "verification", "confirmation"):
    ENTRIES[k] = (jws_of(k), entry_of(k, jws_of(k)))


def case(name: str, kind: str, result: str, **changes: object) -> None:
    jws, entry = ENTRIES[kind]
    anchor = {**entry, **changes}
    expected = {"result": result}
    if result == "included":
        expected |= {k: anchor[k] for k in ("root", "period", "tree_size")}
    CASES.append(
        {"name": f"{kind}: {name}", "kind": kind, "jws": jws, "anchor": anchor}
        | {"expected": expected}
    )


STAMPED = {
    "status": "stamped",
    "gen_time": "2026-12-25T00:16:31.000Z",
    "tsa": "CN=Example Qualified TSA 01, O=Example, C=EU",
    "token_sha256": det("token").hex(),
}
PENDING = {"status": "pending", "gen_time": None, "tsa": None, "token_sha256": None}
YEAR_0 = "0000-01-01T00:00:00.000Z"
FAILED = {**PENDING, "status": "failed"}

for k in ENTRIES:
    case("no timestamp (the authority is off)", k, "included")
    case("pending", k, "included", timestamp=PENDING)
    case("stamped", k, "included", timestamp=STAMPED)
    case("failed", k, "included", timestamp=FAILED)
    case("a timestamp out of form", k, "malformed", timestamp={**STAMPED, "status": "qualified"})


def good(name: str, **changes: object) -> None:
    case(name, "receipt", "included", timestamp={**STAMPED, **changes})


def bad(name: str, value: object) -> None:
    case(name, "receipt", "malformed", timestamp=value)


# the entry's own checks still decide
case("stamped, another root", "receipt", "not_included", root=det("other").hex(), timestamp=STAMPED)
case("stamped, another version", "receipt", "label_mismatch", receipt_version=2, timestamp=STAMPED)
good("a tsa of 256 characters", tsa="C" * 256)
good("a tsa with an escaped character", tsa="CN=Caf\\C3\\A9 TSA, C=EU")
good("a tsa with the first and last printable characters", tsa=" ~")
good("a time with milliseconds", gen_time="2026-12-25T00:16:31.250Z")

bad("null instead of no key", None)
bad("a string", "stamped")
bad("a list", [STAMPED])
bad("an empty object", {})
bad("another member", {**STAMPED, "note": "x"})
bad("an answer of a verifier in it", {**STAMPED, "result": "matches_receipt"})
for key in STAMPED:
    bad(f"no {key}", {k: v for k, v in STAMPED.items() if k != key})
bad("a status that is not a string", {**STAMPED, "status": None})
for key in ("gen_time", "tsa", "token_sha256"):
    bad(f"stamped with {key} null", {**STAMPED, key: None})
    bad(f"pending with {key}", {**PENDING, key: STAMPED[key]})
    bad(f"failed with {key}", {**FAILED, key: STAMPED[key]})
    bad(f"{key} is a number", {**STAMPED, key: 7})
bad("a time without milliseconds", {**STAMPED, "gen_time": "2026-12-25T00:16:31Z"})
bad("a time with an offset", {**STAMPED, "gen_time": "2026-12-25T00:16:31.000+00:00"})
bad("a time that does not exist", {**STAMPED, "gen_time": "2026-02-30T00:16:31.000Z"})
bad("a time in the year 0000", {**STAMPED, "gen_time": YEAR_0})
bad("a time at 24:00", {**STAMPED, "gen_time": "2026-12-25T24:00:00.000Z"})
bad("a leap second", {**STAMPED, "gen_time": "2026-12-31T23:59:60.000Z"})
bad("a time in lower case", {**STAMPED, "gen_time": "2026-12-25t00:16:31.000z"})
bad("a time with a space for the T", {**STAMPED, "gen_time": "2026-12-25 00:16:31.000Z"})
bad("a time with an expanded year", {**STAMPED, "gen_time": "+012026-12-25T00:16:31.000Z"})
bad("a time with a digit outside ASCII", {**STAMPED, "gen_time": "2026-12-25T00:16:3\uff11.000Z"})
bad("a time with a line break after it", {**STAMPED, "gen_time": "2026-12-25T00:16:31.000Z\n"})
bad("an empty tsa", {**STAMPED, "tsa": ""})
bad("a tsa of 257 characters", {**STAMPED, "tsa": "C" * 257})
bad("a tsa outside ASCII", {**STAMPED, "tsa": "CN=Caf\u00e9 TSA"})
bad("a tsa with a control character", {**STAMPED, "tsa": "CN=TSA\u0007"})
bad("a tsa with a tab", {**STAMPED, "tsa": "CN=TSA\t01"})
bad("a tsa with a DEL character", {**STAMPED, "tsa": "CN=TSA\x7f"})
bad("a tsa with a line break after it", {**STAMPED, "tsa": "CN=TSA\n"})
bad("a token hash in upper case", {**STAMPED, "token_sha256": STAMPED["token_sha256"].upper()})
HASH = STAMPED["token_sha256"]
bad("a token hash with a line break after it", {**STAMPED, "token_sha256": HASH + "\n"})
bad("a token hash in a list", {**STAMPED, "token_sha256": [HASH]})
bad("a token hash of 31 bytes", {**STAMPED, "token_sha256": STAMPED["token_sha256"][:62]})

doc = {
    "_about": "The `timestamp` of an anchor entry (ADR-035 §3.4) in verifyAnchorProof: each case "
    "gives the kind, a compact JWS (unsigned, TEST values), an anchor entry and the expected "
    "verdict. An anchor is `malformed` here exactly when the contract refuses it, except for the "
    "year 0000, which the contract takes and the verifiers refuse. No case holds a token: checking "
    "one is a separate step. Written by generate_timestamps.py.",
    "cases": CASES,
}
(HERE / "timestamps.json").write_text(json.dumps(doc, indent=2) + "\n")
