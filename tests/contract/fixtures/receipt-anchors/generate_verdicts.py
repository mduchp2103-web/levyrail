"""Writes verdicts.json, the shared vectors of the receipt-level verdict with anchoring's result
`key_revoked_anchored_before` (ADR-023 §4.3, §9 item 4; ADR-018 §6 step 3 and §9 item 4). Run from
the repository root (needs `cryptography`):

    python3 tests/contract/fixtures/receipt-anchors/generate_verdicts.py
    node_modules/.bin/prettier --write tests/contract/fixtures/receipt-anchors/verdicts.json

The on-chain part is an input here, as ADR-018 §9 item 4 says: `raised[i]` is true when entry i of
`signatures[]` had its payload bytes anchored, checked on the reader's own RPC, before its key's
`untrusted_from`. Each expected verdict is written by hand from the ADRs, not computed. The
receipts and JWSs come from ../signed-receipts/generate_receipts.py (TEST KEYS only); loading it
rewrites its own files, byte for byte the same.
"""

import importlib.util
import json
from pathlib import Path

HERE = Path(__file__).parent
_spec = importlib.util.spec_from_file_location(
    "generate_receipts", HERE.parent / "signed-receipts" / "generate_receipts.py"
)
rc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(rc)

shown, public, entry, payload = rc.shown, rc.public, rc.entry, rc.payload
V1, V2, GOOD, CHECK = rc.V1, rc.V2, rc.GOOD, rc.CHECK
ACTIVE, RETIRED, REVOKED, UNLISTED = rc.ACTIVE, rc.RETIRED, rc.REVOKED, rc.UNLISTED
BAD = {**entry(ACTIVE, V2), "jws": rc.jws.flip_payload_byte(entry(ACTIVE, V2)["jws"])}
ANCHORED = "key_revoked_anchored_before"
CASES = []


def case(name, receipt, raised, result, version, signed_result=None, fields=None,
         earlier_revoked=False):
    expected = {"result": result, "receipt_version": version}
    if result in ("valid", "valid_key_retired", ANCHORED):
        expected["earlier_revoked"] = earlier_revoked
    if signed_result is not None:
        expected["signed_result"] = signed_result
    if fields is not None:
        expected["fields"] = fields
    CASES.append({"name": name, "receipt": receipt, "jwks": "main", "expected_issuer": rc.ISSUER,
                  "raised": raised, "expected": expected})


REVOKED_V1 = [entry(REVOKED, V1)]

# The result itself, and its absence without the on-chain input
case("a revoked key anchored before untrusted_from", shown(V1, signatures=REVOKED_V1), [True],
     ANCHORED, 1)
case("a revoked key, not anchored before untrusted_from", shown(V1, signatures=REVOKED_V1),
     [False], "key_revoked", 1)
case("a revoked key, no on-chain input", shown(V1, signatures=REVOKED_V1), [], "key_revoked", 1)
case("on the public receipt", public(V1, signatures=REVOKED_V1), [True], ANCHORED, 1)

# It never lifts another result: only key_revoked is raised
case("raised on a valid signature", shown(V1, signatures=[GOOD]), [True], "valid", 1)
case("raised on an invalid signature", shown(V2, signatures=[entry(REVOKED, V2), BAD, GOOD]),
     [False, True, False], "key_revoked", 2)
case("raised on an unknown kid", shown(V1, signatures=[entry(UNLISTED, V1), entry(REVOKED, V1)]),
     [True, False], "key_revoked", 1)
case("a revoked key's JWS with another issuer",
     shown(V1, signatures=[entry(REVOKED, payload(1, iss=rc.OTHER))]), [True], "wrong_issuer", 1)
case("labels that are not the JWS's", shown(V1, signatures=[entry(REVOKED, V1, version=2)]),
     [True], "malformed", 2)

# Step 3's order: valid > valid_key_retired > key_revoked_anchored_before > key_revoked
case("revoked anchored, then invalid, in the newest version",
     shown(V2, signatures=[entry(REVOKED, V2), BAD, GOOD]), [True, False, False], ANCHORED, 2)
case("unknown kid then revoked key anchored",
     shown(V1, signatures=[entry(UNLISTED, V1), entry(REVOKED, V1)]), [False, True], ANCHORED, 1)
case("valid beside revoked anchored: valid", shown(V1, signatures=[entry(REVOKED, V1), GOOD]),
     [True, False], "valid", 1)
case("retired beside revoked anchored: retired",
     shown(V1, signatures=[entry(REVOKED, V1), entry(RETIRED, V1)]), [True, False],
     "valid_key_retired", 1)
# invalid_signature, malformed and wrong_issuer rank below unknown_kid (the cap of the rank,
# moved by one with the anchored result; Python review S7)
case("invalid then unknown kid: unknown kid",
     shown(V1, signatures=[{**entry(ACTIVE, V1), "jws": rc.jws.flip_payload_byte(
         entry(ACTIVE, V1)["jws"])}, entry(UNLISTED, V1)]), [False, False], "unknown_kid", 1)
case("two revoked anchored signatures over different payloads",
     shown(V1, signatures=[entry(REVOKED, V1),
                           entry(REVOKED, payload(1, verification__status="FAILED"))]),
     [True, True], "malformed", 1)

# Step 4 applies to it, in both compare paths
case("anchored, the receipt shows another verification status",
     shown(V1, signatures=REVOKED_V1, verification={"status": "UNKNOWN", "results": [CHECK]}),
     [True], "payload_mismatch", 1, ANCHORED, ["verification.status"])
case("anchored, reason set, v2's content", shown(V2, "not_signed_yet", signatures=REVOKED_V1),
     [True], "older_version_signed", 1, ANCHORED)
case("anchored, reason set, another type",
     shown(V2, "not_signed_yet", signatures=REVOKED_V1, type="cms.update_post"), [True],
     "payload_mismatch", 1, ANCHORED, ["type"])

# An older version's best result: a revoked key, anchored or not, is still "an earlier revoked key"
case("v1 by a revoked key anchored, v2 valid",
     shown(V2, signatures=[entry(REVOKED, V1), entry(ACTIVE, V2)]), [True, False], "valid", 2,
     earlier_revoked=True)
case("v1 by a revoked key, v2 by a revoked key anchored",
     shown(V2, signatures=[entry(REVOKED, V1), entry(REVOKED, V2)]), [False, True], ANCHORED, 2,
     earlier_revoked=True)

doc = {
    "_about": "The receipt-level verdict with key_revoked_anchored_before (ADR-023 §4.3, §9 item "
    "4; ADR-018 §6 step 3). Each case gives a receipt as shown, the JWKS to use (from "
    "../signed-receipts/jws.json's `jwks`), the issuer the caller expects, `raised` (raised[i] is "
    "true when entry i of signatures[] was anchored, checked on the reader's own RPC, before its "
    "key's untrusted_from: the on-chain result as an input) and the expected verdict, in the form "
    "of ../signed-receipts/receipts.json, with earlier_revoked also on key_revoked_anchored_before. "
    "Every key is a TEST KEY, never a Levyrail signing key. Written by generate_verdicts.py.",
    "cases": CASES,
}
(HERE / "verdicts.json").write_text(json.dumps(doc, indent=2) + "\n")
