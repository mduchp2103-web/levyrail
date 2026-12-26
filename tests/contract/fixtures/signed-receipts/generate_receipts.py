"""Writes receipts.json, the shared vectors of the receipt-level verdict (ADR-018 §6 "The
receipt-level verdict", amended by #1388). Run from the repository root (needs `cryptography`):

    python3 tests/contract/fixtures/signed-receipts/generate_receipts.py
    node_modules/.bin/prettier --write tests/contract/fixtures/signed-receipts/receipts.json

Each case is a receipt as shown, holding only the fields the verdict reads, with its
`signatures[]` and `unsigned_reason`. It uses the TEST KEYS of generate_jws.py (fixed public seeds,
never a Levyrail signing key). Ed25519 is deterministic, so the output is reproducible.
"""

import copy
import importlib.util
import json
from pathlib import Path

HERE = Path(__file__).parent
_spec = importlib.util.spec_from_file_location("generate_jws", HERE / "generate_jws.py")
jws = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(jws)  # also rewrites jws.json, byte for byte the same

ACTIVE, RETIRED, REVOKED, UNLISTED = jws.ACTIVE, jws.RETIRED, jws.REVOKED, jws.UNLISTED
ISSUER, OTHER, jcs = jws.ISSUER, jws.OTHER, jws.jcs
ACTION = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1a01"
OTHER_ACTION = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1a02"
HOST = "shop-a.example.com"
CHECK = {"check": "post_status", "result": "pass", "checked_at": "2026-12-16T14:00:05.120Z"}
LINK = {"check": "public_url", "result": "pass", "checked_at": "2026-12-16T14:00:06.000Z"}


def payload(version=1, **changes):
    p = copy.deepcopy(jws.PAYLOAD)
    p["receipt_version"] = version
    for path, value in changes.items():
        *parents, last = path.split("__")
        o = p
        for k in parents:
            o = o[k]
        if value is DROP:
            del o[last]
        else:
            o[last] = value
    return p


DROP = object()


def entry(key, p, version=None, kid=None):
    return {
        "receipt_version": p["receipt_version"] if version is None else version,
        "kid": kid or key.kid,
        "jws": key.sign(jcs(p)),
        "signed_at": "2026-12-16T14:00:10.000Z",
    }


def shown(p, reason=None, signatures=(), **over):
    """The private receipt showing payload p's content (`levyrail.receipt.v1`)."""
    r = {
        "schema": "levyrail.receipt.v1",
        "action_id": p["action_id"],
        "type": p["type"],
        "snapshot": {"hash": p["snapshot"]["hash"]},
        "target": {"kind": "cms_post", "host": p["target"]["host"]} if "target" in p else
        {"kind": "generic"},
        "evidence_level": p["verification"]["evidence_level"],
        "execution": {"status": p["execution"]["status"], "closed_at": p["execution"]["closed_at"]},
        "verification": {
            "status": p["verification"]["status"],
            "results": [dict(c) for c in p["verification"]["checks"]],
        },
        "signatures": list(signatures),
        "unsigned_reason": reason,
    }
    if "undoes" in p:
        r["undoes"] = p["undoes"]
    r.update(over)
    return r


def public(p, reason=None, signatures=(), checks=None, **over):
    """The public receipt (`levyrail.public_receipt.v1`) showing payload p: passing checks only."""
    r = {
        "schema": "levyrail.public_receipt.v1",
        "action_id": p["action_id"],
        "type": p["type"],
        "snapshot": {"hash": p["snapshot"]["hash"]},
        "target": {"host": p["target"]["host"]},
        "execution": {"status": p["execution"]["status"], "closed_at": p["execution"]["closed_at"]},
        "verification": {
            "status": p["verification"]["status"],
            "checks": [c for c in p["verification"]["checks"] if c["result"] == "pass"]
            if checks is None
            else checks,
        },
        "signatures": list(signatures),
        "unsigned_reason": reason,
    }
    if "undoes" in p:
        r["undoes"] = p["undoes"]
    r.update(over)
    return r


V1 = payload(1)
V2 = payload(2, verification__checks=[CHECK, LINK])
V3 = payload(3, verification__status="FAILED")
GOOD = entry(ACTIVE, V1)
CASES = []


def case(name, receipt, result, version, signed_result=None, fields=None, jwks="main",
         earlier_revoked=False):
    expected = {"result": result, "receipt_version": version}
    if result in ("valid", "valid_key_retired"):
        expected["earlier_revoked"] = earlier_revoked
    if signed_result is not None:
        expected["signed_result"] = signed_result
    if fields is not None:
        expected["fields"] = fields
    CASES.append({"name": name, "receipt": receipt, "jwks": jwks, "expected_issuer": ISSUER,
                  "expected": expected})


def without(d, key):
    d = dict(d)
    del d[key]
    return d


# Unsigned and the plain results
case("no signatures: unsigned", shown(V1, "not_signed_yet"), "unsigned", None)
case("signatures absent: unsigned", without(without(shown(V1), "signatures"), "unsigned_reason"),
     "unsigned", None)
case("valid", shown(V1, signatures=[GOOD]), "valid", 1)
case("valid on the public receipt", public(V1, signatures=[GOOD]), "valid", 1)
case("a retired key", shown(V1, signatures=[entry(RETIRED, V1)]), "valid_key_retired", 1)
case("a revoked key", shown(V1, signatures=[entry(REVOKED, V1)]), "key_revoked", 1)
case("an unknown kid", shown(V1, signatures=[entry(UNLISTED, V1)]), "unknown_kid", 1)
case("another issuer in the payload",
     shown(V1, signatures=[entry(ACTIVE, payload(1, iss=OTHER))]), "wrong_issuer", 1)

# Step 2: labels and the action
case("X's JWS on receipt Y", shown(payload(1, action_id=OTHER_ACTION), signatures=[GOOD]),
     "malformed", 1)
case("v1's JWS labelled receipt_version 2", shown(V1, signatures=[entry(ACTIVE, V1, version=2)]),
     "malformed", 2)
case("a kid label that is not the JWS's", shown(V1, signatures=[entry(ACTIVE, V1, kid=RETIRED.kid)]),
     "malformed", 1)

# Step 3: the newest version, the best result, identical payloads
case("v2 and v1 signed: the newest decides", shown(V2, signatures=[entry(ACTIVE, V2), GOOD]),
     "valid", 2)
case("a newer version with one revoked and one invalid signature",
     shown(V2, signatures=[entry(REVOKED, V2),
                           {**entry(ACTIVE, V2), "jws": jws.flip_payload_byte(entry(ACTIVE, V2)["jws"])},
                           GOOD]),
     "key_revoked", 2)
case("the newest entry invalid_signature",
     shown(V2, signatures=[{**entry(ACTIVE, V2), "jws": jws.flip_payload_byte(entry(ACTIVE, V2)["jws"])},
                           GOOD]),
     "invalid_signature", 2)
case("valid beside revoked in one version: valid", shown(V1, signatures=[entry(REVOKED, V1), GOOD]),
     "valid", 1)
case("two valid signatures of one version over different payloads",
     shown(V1, signatures=[GOOD, entry(RETIRED, payload(1, verification__status="FAILED"))]),
     "malformed", 1)

# Step 4, unsigned_reason null: the full compare
case("v1's JWS on a receipt showing v2's content", shown(V2, signatures=[GOOD]), "payload_mismatch",
     1, "valid", ["verification.checks"])
for name, over, field in [
    ("type", {"type": "cms.update_post"}, "type"),
    ("snapshot.hash", {"snapshot": {"hash": "0" * 64}}, "snapshot.hash"),
    ("target.host", {"target": {"kind": "cms_post", "host": "shop-b.example.com"}}, "target.host"),
    ("target on one side only", {"target": {"kind": "generic"}}, "target.host"),
    ("execution.status", {"execution": {"status": "FAILED", "closed_at": V1["execution"]["closed_at"]}},
     "execution.status"),
    ("closed_at", {"execution": {"status": "SUCCEEDED", "closed_at": "2026-12-16T14:00:00.001Z"}},
     "execution.closed_at"),
    ("verification.status",
     {"verification": {"status": "UNKNOWN", "results": [CHECK]}}, "verification.status"),
    ("evidence_level", {"evidence_level": "observed"}, "verification.evidence_level"),
    ("one more check", {"verification": {"status": "VERIFIED", "results": [CHECK, LINK]}},
     "verification.checks"),
    ("one check less", {"verification": {"status": "VERIFIED", "results": []}}, "verification.checks"),
]:
    case(f"a different {name}", shown(V1, signatures=[GOOD], **over), "payload_mismatch", 1, "valid",
         [field])
case("closed_at with more digits, the same millisecond",
     shown(V1, signatures=[GOOD], execution={"status": "SUCCEEDED",
                                             "closed_at": "2026-12-16T14:00:00.000999Z"}),
     "valid", 1)
case("a public receipt with fewer checks than the payload",
     public(V2, signatures=[entry(ACTIVE, V2)], checks=[CHECK]), "valid", 2)
case("a public receipt with a check the payload does not hold",
     public(V1, signatures=[GOOD], checks=[CHECK, LINK]), "payload_mismatch", 1, "valid",
     ["verification.checks"])

# Step 4, unsigned_reason set: only what no later version can change
for reason in ["not_signed_yet", "held_for_review", "a_reason_not_known_yet"]:
    case(f"v1 signed, v2's content, {reason}", shown(V2, reason, signatures=[GOOD]),
         "older_version_signed", 1, "valid")
case("v1 signed by a retired key, v2's content", shown(V2, "not_signed_yet",
                                                      signatures=[entry(RETIRED, V1)]),
     "older_version_signed", 1, "valid_key_retired")
case("v1 and v2 signed under v3's content",
     shown(V3, "not_signed_yet", signatures=[entry(ACTIVE, V2), GOOD]), "older_version_signed", 2,
     "valid")
case("reason set, a revoked key", shown(V2, "not_signed_yet", signatures=[entry(REVOKED, V1)]),
     "key_revoked", 1)
for name, over, field in [
    ("type", {"type": "cms.update_post"}, "type"),
    ("snapshot.hash", {"snapshot": {"hash": "0" * 64}}, "snapshot.hash"),
    ("target.host", {"target": {"kind": "cms_post", "host": "shop-b.example.com"}}, "target.host"),
    ("target on one side only", {"target": {"kind": "generic"}}, "target.host"),
]:
    case(f"reason set, a different {name}", shown(V2, "not_signed_yet", signatures=[GOOD], **over),
         "payload_mismatch", 1, "valid", [field])
case("reason set, v1 FAILED under a receipt showing SUCCEEDED",
     shown(V2, "not_signed_yet", signatures=[entry(ACTIVE, payload(1, execution__status="FAILED"))]),
     "payload_mismatch", 1, "valid", ["execution.status"])
case("reason set, v1 UNKNOWN under a receipt showing SUCCEEDED",
     shown(V2, "not_signed_yet", signatures=[
         entry(ACTIVE, payload(1, execution__status="UNKNOWN", execution__closed_at=None))]),
     "older_version_signed", 1, "valid")

# Review additions: duplicate checks, public receipts of other types, reasons out of form, and the
# rest of ADR-018 §6's list
DUP = payload(1, verification__checks=[CHECK, CHECK])
case("two equal signed checks shown as such", shown(DUP, signatures=[entry(ACTIVE, DUP)]), "valid", 1)
case("two equal signed checks, one shown replaced by another",
     shown(DUP, signatures=[entry(ACTIVE, DUP)],
           verification={"status": "VERIFIED", "results": [CHECK, LINK]}),
     "payload_mismatch", 1, "valid", ["verification.checks"])
NOTION = payload(1, type="notion.create_page", target=DROP)
NOTION_PUBLIC = {
    "schema": "levyrail.public_receipt.v1",
    "action_id": ACTION,
    "type": "notion.create_page",
    "snapshot": {"hash": NOTION["snapshot"]["hash"]},
    "verification": {"checks": [CHECK]},
    "signatures": [entry(ACTIVE, NOTION)],
    "unsigned_reason": None,
}
case("a public receipt of another type, without execution or status", NOTION_PUBLIC, "valid", 1)
cms_public = public(V1, signatures=[GOOD])
del cms_public["execution"]
case("a public cms.publish_post receipt without its execution", cms_public, "payload_mismatch", 1,
     "valid", ["execution.status", "execution.closed_at"])
for value, label in [(0, "0"), (False, "false"), ({}, "an object")]:
    case(f"unsigned_reason {label}: not the signed content", shown(V2, value, signatures=[GOOD]),
         "older_version_signed", 1, "valid")
case("reason set, the newest entry invalid_signature",
     shown(V2, "not_signed_yet",
           signatures=[{**entry(ACTIVE, V2), "jws": jws.flip_payload_byte(entry(ACTIVE, V2)["jws"])},
                       GOOD]),
     "invalid_signature", 2)
# A cms.publish_post payload without target (a host that is not public, ADR-018a §2.5): an
# honest receipt shows no host, so a shown one is a mismatch on either shape
NO_TARGET = payload(1, target=DROP)
case("a payload without target, a cms_post receipt with a host",
     shown(NO_TARGET, signatures=[entry(ACTIVE, NO_TARGET)],
           target={"kind": "cms_post", "host": HOST}),
     "payload_mismatch", 1, "valid", ["target.host"])
no_target_public = public(V1, signatures=[entry(ACTIVE, NO_TARGET)])
case("a payload without target, a public receipt with a host", no_target_public,
     "payload_mismatch", 1, "valid", ["target.host"])
case("a cms payload without target, a cms_post receipt naming another site",
     shown(NO_TARGET, signatures=[entry(ACTIVE, NO_TARGET)],
           target={"kind": "cms_post", "host": "evil.example.org"}),
     "payload_mismatch", 1, "valid", ["target.host"])
case("reason set, a different closed_at under a final status",
     shown(V2, "not_signed_yet", signatures=[GOOD],
           execution={"status": "SUCCEEDED", "closed_at": "2026-12-16T14:00:01.000Z"}),
     "payload_mismatch", 1, "valid", ["execution.closed_at"])
case("reason set on the public receipt", public(V2, "not_signed_yet", signatures=[GOOD]),
     "older_version_signed", 1, "valid")
case("a retired and an active signature over one payload", shown(V1, signatures=[GOOD, entry(RETIRED, V1)]),
     "valid", 1)

# Gate review additions (C4 on #1477)
# `undoes` (ADR-020 §3.6): part of a v2 payload; both absent (or shown null) is equal
UNDO = payload(1, schema="levyrail.signed_receipt.v2", undoes=OTHER_ACTION)
UNDO_GOOD = entry(ACTIVE, UNDO)
ELSEWHERE = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1a03"
case("a v2 undo receipt showing its undoes", shown(UNDO, signatures=[UNDO_GOOD]), "valid", 1)
case("a v2 undo receipt on the public receipt", public(UNDO, signatures=[UNDO_GOOD]), "valid", 1)
case("a v2 undo receipt showing another undoes",
     shown(UNDO, signatures=[UNDO_GOOD], undoes=ELSEWHERE),
     "payload_mismatch", 1, "valid", ["undoes"])
case("a v2 undo receipt on the public receipt showing another undoes",
     public(UNDO, signatures=[UNDO_GOOD], undoes=ELSEWHERE), "payload_mismatch", 1, "valid",
     ["undoes"])
case("a v2 undo receipt not showing its undoes",
     without(shown(UNDO, signatures=[UNDO_GOOD]), "undoes"), "payload_mismatch", 1, "valid",
     ["undoes"])
case("a v1 payload under a receipt showing undoes",
     shown(V1, signatures=[GOOD], undoes=OTHER_ACTION),
     "payload_mismatch", 1, "valid", ["undoes"])
case("a v1 payload under a receipt showing undoes null", shown(V1, signatures=[GOOD], undoes=None),
     "valid", 1)
UNDO2 = payload(2, schema="levyrail.signed_receipt.v2", undoes=OTHER_ACTION,
                verification__checks=[CHECK, LINK])
case("reason set, v1 of an undo signed, v2's content", shown(UNDO2, "not_signed_yet",
                                                            signatures=[UNDO_GOOD]),
     "older_version_signed", 1, "valid")
case("reason set, v1 of an undo signed, another undoes shown",
     shown(UNDO2, "not_signed_yet", signatures=[UNDO_GOOD], undoes=ELSEWHERE),
     "payload_mismatch", 1, "valid", ["undoes"])
case("reason set, a v1 payload under a receipt showing undoes",
     shown(V2, "not_signed_yet", signatures=[GOOD], undoes=OTHER_ACTION),
     "payload_mismatch", 1, "valid", ["undoes"])

# An action without a site, shown honestly on its public receipt with the customer's host
# (spec §6.6)
generic_public = dict(NOTION_PUBLIC, target={"host": HOST})
case("a public receipt of a generic action showing a host the payload does not sign",
     generic_public, "valid", 1)
generic_private = shown(NOTION, signatures=[entry(ACTIVE, NOTION)],
                       target={"kind": "generic", "host": HOST, "url": f"https://{HOST}/"})
case("a private receipt of a generic action with the customer's host", generic_private, "valid", 1)
case("a public receipt without the target the payload signs",
     without(public(V1, signatures=[GOOD]), "target"), "payload_mismatch", 1, "valid",
     ["target.host"])

# Several versions with the older one listed first
case("v1 then v2 signed: the newest decides", shown(V2, signatures=[GOOD, entry(ACTIVE, V2)]),
     "valid", 2)
case("reason set, v1 then v2 signed under v3's content",
     shown(V3, "not_signed_yet", signatures=[GOOD, entry(ACTIVE, V2)]), "older_version_signed", 2,
     "valid")

# Public receipts compare the execution and verification status by value
FAILED = payload(1, execution__status="FAILED", verification__status="FAILED",
                 verification__checks=[CHECK, dict(LINK, result="fail")])
FAILED_GOOD = entry(ACTIVE, FAILED)
case("a public receipt of a FAILED action shown as such", public(FAILED, signatures=[FAILED_GOOD]),
     "valid", 1)
case("a public receipt showing SUCCEEDED over a FAILED payload",
     public(FAILED, signatures=[FAILED_GOOD],
            execution={"status": "SUCCEEDED", "closed_at": FAILED["execution"]["closed_at"]}),
     "payload_mismatch", 1, "valid", ["execution.status"])
case("a public receipt showing VERIFIED over a FAILED verification",
     public(FAILED, signatures=[FAILED_GOOD],
            verification={"status": "VERIFIED", "checks": [CHECK]}),
     "payload_mismatch", 1, "valid", ["verification.status"])
case("a public receipt of another type showing a status the payload does not hold",
     dict(NOTION_PUBLIC, verification={"status": "FAILED", "checks": [CHECK]}),
     "payload_mismatch", 1, "valid", ["verification.status"])

# Step 3's order between key_revoked and unknown_kid, in either position
case("unknown kid then revoked key in one version",
     shown(V1, signatures=[entry(UNLISTED, V1), entry(REVOKED, V1)]), "key_revoked", 1)
case("revoked key then unknown kid in one version",
     shown(V1, signatures=[entry(REVOKED, V1), entry(UNLISTED, V1)]), "key_revoked", 1)

# The private checks are a multiset: equal sizes with other counts differ
TRIPLE = payload(1, verification__checks=[CHECK, CHECK, LINK])
case("signed checks [C, C, L] shown as [C, L, L]",
     shown(TRIPLE, signatures=[entry(ACTIVE, TRIPLE)],
           verification={"status": "VERIFIED", "results": [CHECK, LINK, LINK]}),
     "payload_mismatch", 1, "valid", ["verification.checks"])

# An empty unsigned_reason is still a string: only the fixed fields are compared
case("unsigned_reason empty: not the signed content", shown(V2, "", signatures=[GOOD]),
     "older_version_signed", 1, "valid")

# An older version whose best result is key_revoked (ADR-018 §7)
case("v1 by a revoked key, v2 valid", shown(V2, signatures=[entry(REVOKED, V1), entry(ACTIVE, V2)]),
     "valid", 2, earlier_revoked=True)
case("v1 by a revoked key, v2 by a retired key",
     shown(V2, signatures=[entry(REVOKED, V1), entry(RETIRED, V2)]), "valid_key_retired", 2,
     earlier_revoked=True)
case("v1 by a revoked and an active key, v2 valid",
     shown(V2, signatures=[entry(REVOKED, V1), GOOD, entry(ACTIVE, V2)]), "valid", 2)

# A signed evidence_level of null (ADR-018 §2) is equal to a shown null, and only to it
NO_LEVEL = payload(1, verification__evidence_level=None)
NO_LEVEL_GOOD = entry(ACTIVE, NO_LEVEL)
case("a signed evidence_level of null shown as null", shown(NO_LEVEL, signatures=[NO_LEVEL_GOOD]),
     "valid", 1)
case("a signed evidence_level of null shown as observed",
     shown(NO_LEVEL, signatures=[NO_LEVEL_GOOD], evidence_level="observed"), "payload_mismatch", 1,
     "valid", ["verification.evidence_level"])

# A second action on a second site, on the public receipt
SITE_B = payload(1, action_id=OTHER_ACTION, target__host="shop-b.example.com")
case("a second action and site on the public receipt",
     public(SITE_B, signatures=[entry(ACTIVE, SITE_B)]), "valid", 1)

# F4-13 (round 2, row 2; ADR-018 §6 as amended): a public receipt that shows `provider` or
# `evidence_level` (a connector receipt, ADR-037 §3) must show its verification status (its
# execution is compared when shown), its evidence_level is compared, and it shows at least one
# check: a page cannot claim more than was signed by leaving the status out
CONNECTOR_FAILED = payload(1, type="notion.update_page", target=DROP, execution__status="FAILED",
                           verification__status="FAILED",
                           verification__evidence_level="self_reported", verification__checks=[])
case("a connector public receipt showing verified over a payload signed FAILED, statuses left out",
     {
         "schema": "levyrail.public_receipt.v1",
         "action_id": ACTION,
         "type": "notion.update_page",
         "provider": "notion",
         "snapshot": {"hash": CONNECTOR_FAILED["snapshot"]["hash"]},
         "verification": {"evidence_level": "verified", "checks": []},
         "signatures": [entry(ACTIVE, CONNECTOR_FAILED)],
         "unsigned_reason": None,
     },
     "payload_mismatch", 1, "valid",
     ["verification.status", "verification.evidence_level", "verification.checks"])
CONNECTOR_OBSERVED = payload(1, type="notion.update_page", target=DROP,
                             verification__evidence_level="observed")


def connector_public(p, level="verified", checks=None):
    return {
        "schema": "levyrail.public_receipt.v1",
        "action_id": ACTION,
        "type": "notion.update_page",
        "provider": "notion",
        "snapshot": {"hash": p["snapshot"]["hash"]},
        "execution": {"status": p["execution"]["status"], "closed_at": p["execution"]["closed_at"]},
        "verification": {"status": p["verification"]["status"], "evidence_level": level,
                         "checks": [CHECK] if checks is None else checks},
        "signatures": [entry(ACTIVE, p)],
        "unsigned_reason": None,
    }


case("a connector public receipt showing verified over a payload signed observed",
     connector_public(CONNECTOR_OBSERVED), "payload_mismatch", 1, "valid",
     ["verification.evidence_level"])
CONNECTOR = payload(1, type="notion.update_page", target=DROP)
case("a connector public receipt shown as signed", connector_public(CONNECTOR), "valid", 1)
case("a connector public receipt showing no check", connector_public(CONNECTOR, checks=[]),
     "payload_mismatch", 1, "valid", ["verification.checks"])
_NO_CHECKS = connector_public(CONNECTOR)
_NO_CHECKS = _NO_CHECKS | {"verification": {k: v for k, v in _NO_CHECKS["verification"].items()
                                             if k != "checks"}}
case("a connector public receipt with no checks list", _NO_CHECKS, "payload_mismatch", 1, "valid",
     ["verification.checks"])
_NO_EXECUTION = {k: v for k, v in connector_public(CONNECTOR).items() if k != "execution"}
case("a connector public receipt shown as signed, before its execution is shown", _NO_EXECUTION,
     "valid", 1)


def _without_status(page, **drop):
    v = {k: x for k, x in page["verification"].items() if k != "status" and k not in drop}
    return {k: x for k, x in page.items() if k not in drop} | {"verification": v}


case("a connector public receipt showing provider but no verification status",
     _without_status(connector_public(CONNECTOR), evidence_level=True),
     "payload_mismatch", 1, "valid", ["verification.status"])
case("a public receipt showing evidence_level but no provider and no verification status",
     _without_status(connector_public(CONNECTOR), provider=True),
     "payload_mismatch", 1, "valid", ["verification.status"])

doc = {
    "_about": "The receipt-level verdict (ADR-018 §6, amended by #1388): each case gives a receipt "
    "as shown (only the fields the verdict reads, with signatures[] and unsigned_reason), the JWKS to "
    "use (from jws.json's `jwks`), the issuer the caller expects, and the expected result, the "
    "deciding receipt_version, for valid and valid_key_retired whether an older version's best "
    "result is key_revoked (earlier_revoked), for payload_mismatch and older_version_signed the "
    "deciding version's own result, and for payload_mismatch the fields that differ. Every key is "
    "a TEST KEY from "
    "generate_jws.py, never a Levyrail signing key. Written by generate_receipts.py.",
    "cases": CASES,
}
(HERE / "receipts.json").write_text(json.dumps(doc, indent=2) + "\n")
