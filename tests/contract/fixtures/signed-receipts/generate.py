"""Writes canonicalize.json and payloads.json, the shared vectors of the signed receipt payload
(ADR-018 §2, §6; v2 of ADR-020 §3.6). Run from the repository root:

    python3 tests/contract/fixtures/signed-receipts/generate.py

Expected canonical strings are written by hand from RFC 8785, or computed with json.dumps on
ASCII-only data (equal to RFC 8785 there), never by the SDK under test.
"""

import copy
import json
from pathlib import Path

HERE = Path(__file__).parent

# Each input is JSON text, so number spellings such as 1E30 or 4.50 reach the parser as written.
CANONICALIZE = [
    {
        "name": "RFC 8785 §3.2.2 example: numbers, string escapes, literals",
        "input_json": '{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],'
        '"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}',
        "expected": '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],'
        '"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
    },
    {
        "name": "RFC 8785 §3.2.3 example: members sorted by UTF-16 code units",
        "input_json": '{"\\u20ac":"Euro Sign","\\r":"Carriage Return","\\ufb33":"Hebrew Letter Dalet With Dagesh",'
        '"1":"One","\\ud83d\\ude00":"Emoji: Grinning Face","\\u0080":"Control",'
        '"\\u00f6":"Latin Small Letter O With Diaeresis"}',
        "expected": '{"\\r":"Carriage Return","1":"One","\u0080":"Control",'
        '"ö":"Latin Small Letter O With Diaeresis","€":"Euro Sign",'
        '"\U0001F600":"Emoji: Grinning Face","דּ":"Hebrew Letter Dalet With Dagesh"}',
    },
    {
        "name": "whitespace removed, nested objects sorted, arrays keep their order",
        "input_json": '{ "b" : [ 3, 1, 2 ], "a" : { "z" : null, "y" : "x" } }',
        "expected": '{"a":{"y":"x","z":null},"b":[3,1,2]}',
    },
    {
        "name": "minus zero is 0; integers stay integers; small and large exponents",
        "input_json": "[-0, 1, 100, 1e21, 1e-7, 123456789012345680000, 0.1]",
        "expected": "[0,1,100,1e+21,1e-7,123456789012345680000,0.1]",
    },
    {
        "name": "numbers are IEEE 754 doubles in ECMAScript form, however they are spelled",
        "input_json": "[1E20, 1.0, 9007199254740993, 0.000001, 5e-324, 1.7976931348623157e308, -1.5e-10]",
        "expected": "[100000000000000000000,1,9007199254740992,0.000001,5e-324,"
        "1.7976931348623157e+308,-1.5e-10]",
    },
    {
        "name": "control characters escaped in short form where JSON has one, else \\u00XX lower case",
        "input_json": '["\\u0008\\u0009\\u000a\\u000c\\u000d\\u0001\\u001f\\u007f"]',
        "expected": '["\\b\\t\\n\\f\\r\\u0001\\u001f\u007f"]',
    },
    {
        "name": "U+2028 and U+2029 stay as they are",
        "input_json": '["\\u2028\\u2029"]',
        "expected": '["\u2028\u2029"]',
    },
]

# JSON text that a parser may accept but that has no RFC 8785 form: parsing or canonicalizing it
# must fail.
REFUSE = [
    {"name": "a lone high surrogate", "input_json": '"\\ud800"'},
    {"name": "a lone low surrogate", "input_json": '"a\\udc00"'},
    {"name": "a lone surrogate in a member name", "input_json": '{"\\udbff":1}'},
    {"name": "NaN", "input_json": "[NaN]"},
    {"name": "Infinity", "input_json": "[Infinity]"},
    {"name": "-Infinity", "input_json": "[-Infinity]"},
    {"name": "a number too large for a double", "input_json": "[1e400]"},
]

ACTION = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1a01"
UNDOES = "5c1e0e52-2d43-4b8e-8f3a-0c4b7d9e2f10"
BASE = {
    "iss": "https://api.levyrail.com",
    "schema": "levyrail.signed_receipt.v1",
    "action_id": ACTION,
    "receipt_version": 2,
    "type": "cms.publish_post",
    "snapshot": {"hash": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"},
    "target": {"host": "shop-a.example.com"},
    "execution": {"status": "SUCCEEDED", "closed_at": "2026-12-16T14:00:00.000Z"},
    "verification": {
        "status": "VERIFIED",
        "evidence_level": "verified",
        "checks": [
            {"check": "content_hash", "result": "pass", "checked_at": "2026-12-16T14:00:05.120Z"},
            {"check": "post_status", "result": "pass", "checked_at": "2026-12-16T14:00:05.120Z"},
            {"check": "post_status", "result": "unknown", "checked_at": "2026-12-16T14:00:05.120Z"},
            {"check": "slug", "result": "fail", "checked_at": "2026-12-16T14:01:00.000Z"},
        ],
    },
}


def made(*changes):
    """BASE with each change applied: (path, value) sets, (path,) deletes."""
    p = copy.deepcopy(BASE)
    for change in changes:
        path = change[0]
        o = p
        for k in path[:-1]:
            o = o[k]
        if len(change) == 1:
            del o[path[-1]]
        else:
            o[path[-1]] = change[1]
    return p


def swapped(i, j):
    """BASE with checks i and j swapped and nothing else changed."""
    p = copy.deepcopy(BASE)
    c = p["verification"]["checks"]
    c[i], c[j] = c[j], c[i]
    return p


CHECKS = ["verification", "checks"]
VALID = [
    ("v1 with a public host and four checks", BASE),
    ("v1 without target (the host is not public)", made((["target"],))),
    (
        "v1 UNKNOWN: closed_at null, NOT_CHECKED, no evidence level, no checks",
        made(
            (["execution"], {"status": "UNKNOWN", "closed_at": None}),
            (["verification"], {"status": "NOT_CHECKED", "evidence_level": None, "checks": []}),
        ),
    ),
    (
        "v1 FAILED, a custom type, a development issuer with a port",
        made(
            (["execution", "status"], "FAILED"),
            (["type"], "custom.send_invoice_reminder"),
            (["iss"], "http://localhost:8080"),
        ),
    ),
    ("a public IPv4 address as the host", made((["target", "host"], "93.184.216.34"))),
    (
        "two equal checks in a row are kept (the order is fixed, not uniqueness)",
        made((CHECKS + [2], copy.deepcopy(BASE["verification"]["checks"][1]))),
    ),
    ("a year below 100 is a calendar year", made((["execution", "closed_at"], "0099-03-01T00:00:00.000Z"))),
    (
        "v2 (an undo's receipt) is v1 plus undoes",
        made(
            (["schema"], "levyrail.signed_receipt.v2"),
            (["type"], "cms.unpublish_post"),
            (["undoes"], UNDOES),
        ),
    ),
]

CLOSED = ["execution", "closed_at"]
INVALID = [
    ("not an object", [BASE], "$"),
    ("an unknown top-level key", made((["cost"], "1")), "$.cost"),
    ("v1 carrying undoes", made((["undoes"], UNDOES)), "$.undoes"),
    ("v2 without undoes", made((["schema"], "levyrail.signed_receipt.v2")), "$.undoes"),
    (
        "v2 with undoes in upper case",
        made((["schema"], "levyrail.signed_receipt.v2"), (["undoes"], UNDOES.upper())),
        "$.undoes",
    ),
    ("an unknown schema", made((["schema"], "levyrail.signed_receipt.v3")), "$.schema"),
    ("iss missing", made((["iss"],)), "$.iss"),
    ("iss with a trailing slash", made((["iss"], "https://api.levyrail.com/")), "$.iss"),
    ("iss over plain http on a public host", made((["iss"], "http://api.levyrail.com")), "$.iss"),
    ("iss longer than an origin can be", made((["iss"], "https://" + ".".join(["a" * 63] * 5))), "$.iss"),
    ("action_id in upper case", made((["action_id"], ACTION.upper())), "$.action_id"),
    ("action_id with a trailing newline", made((["action_id"], ACTION + "\n")), "$.action_id"),
    ("receipt_version 0", made((["receipt_version"], 0)), "$.receipt_version"),
    ("receipt_version not an integer", made((["receipt_version"], 1.5)), "$.receipt_version"),
    ("receipt_version as a string", made((["receipt_version"], "2")), "$.receipt_version"),
    ("receipt_version true", made((["receipt_version"], True)), "$.receipt_version"),
    ("receipt_version past 2^53 - 1", made((["receipt_version"], 9007199254740992)), "$.receipt_version"),
    ("type not a label", made((["type"], "Publish post")), "$.type"),
    ("snapshot.hash in upper case", made((["snapshot", "hash"], BASE["snapshot"]["hash"].upper())), "$.snapshot.hash"),
    ("snapshot.hash with a trailing newline", made((["snapshot", "hash"], BASE["snapshot"]["hash"] + "\n")), "$.snapshot.hash"),
    ("snapshot with another key", made((["snapshot", "size"], "12")), "$.snapshot.size"),
    ("target as an empty object", made((["target"], {})), "$.target.host"),
    ("target null", made((["target"], None)), "$.target"),
    ("target.host in upper case", made((["target", "host"], "Shop-A.example.com")), "$.target.host"),
    ("target.host with a path", made((["target", "host"], "shop-a.example.com/post/1")), "$.target.host"),
    ("target.host of one label", made((["target", "host"], "shop")), "$.target.host"),
    ("target.host with a local-only suffix", made((["target", "host"], "shop.internal")), "$.target.host"),
    ("target.host whose last label is a number", made((["target", "host"], "127.1")), "$.target.host"),
    ("target.host a private IPv4 address", made((["target", "host"], "10.0.0.1")), "$.target.host"),
    ("target.host with a trailing newline", made((["target", "host"], "shop-a.example.com\n")), "$.target.host"),
    ("target.host an IPv4 octet over 255", made((["target", "host"], "256.1.1.1")), "$.target.host"),
    ("target.host an IPv4 octet with a leading zero", made((["target", "host"], "08.8.8.8")), "$.target.host"),
    ("target.host over 253 characters", made((["target", "host"], ".".join(["a" * 63] * 4) + ".com")), "$.target.host"),
    ("execution without closed_at", made((CLOSED,)), "$.execution.closed_at"),
    ("execution UNKNOWN with closed_at", made((["execution", "status"], "UNKNOWN")), "$.execution.closed_at"),
    ("execution SUCCEEDED with closed_at null", made((CLOSED, None)), "$.execution.closed_at"),
    ("execution status not closed", made((["execution", "status"], "QUEUED")), "$.execution.status"),
    ("closed_at without milliseconds", made((CLOSED, "2026-12-16T14:00:00Z")), "$.execution.closed_at"),
    ("closed_at with microseconds", made((CLOSED, "2026-12-16T14:00:00.000000Z")), "$.execution.closed_at"),
    ("closed_at with an offset", made((CLOSED, "2026-12-16T15:00:00.000+01:00")), "$.execution.closed_at"),
    ("closed_at with a trailing newline", made((CLOSED, "2026-12-16T14:00:00.000Z\n")), "$.execution.closed_at"),
    ("closed_at with a non-ASCII digit", made((CLOSED, "2026-12-16T14:00:0٠.000Z")), "$.execution.closed_at"),
    ("closed_at on a day that does not exist", made((CLOSED, "2026-02-30T14:00:00.000Z")), "$.execution.closed_at"),
    ("closed_at on 29 February of a common year", made((CLOSED, "2027-02-29T14:00:00.000Z")), "$.execution.closed_at"),
    ("closed_at at a leap second", made((CLOSED, "2026-12-31T23:59:60.000Z")), "$.execution.closed_at"),
    ("closed_at in year 0000", made((CLOSED, "0000-03-01T00:00:00.000Z")), "$.execution.closed_at"),
    ("closed_at at 24:00", made((CLOSED, "2026-12-16T24:00:00.000Z")), "$.execution.closed_at"),
    ("verification status unknown to v1", made((["verification", "status"], "PASSED")), "$.verification.status"),
    ("evidence_level unknown to v1", made((["verification", "evidence_level"], "strong")), "$.verification.evidence_level"),
    ("checks not an array", made((CHECKS, {})), "$.verification.checks"),
    ("a check label not in the label form", made((CHECKS + [0, "check"], "Content-Hash")), "$.verification.checks[0].check"),
    ("a check result unknown to v1", made((CHECKS + [0, "result"], "ok")), "$.verification.checks[0].result"),
    ("a check with another key", made((CHECKS + [0, "detail"], "x")), "$.verification.checks[0].detail"),
    ("a check without checked_at", made((CHECKS + [0, "checked_at"],)), "$.verification.checks[0].checked_at"),
    ("checks out of order by checked_at", swapped(2, 3), "$.verification.checks[3]"),
    ("checks out of order by check within one checked_at", swapped(0, 1), "$.verification.checks[1]"),
    ("checks out of order by result within one check", swapped(1, 2), "$.verification.checks[2]"),
]


def canonical(p):
    text = json.dumps(p, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    assert text.isascii()
    return text


def write(name, doc):
    (HERE / name).write_text(json.dumps(doc, indent=2) + "\n")


write(
    "canonicalize.json",
    {
        "_about": "RFC 8785 vectors for the canonicalizer of ADR-018 §6, shared by the TypeScript and "
        "Python SDKs. `canonicalize`: input JSON text and its canonical form. `refuse`: JSON text that "
        "has no canonical form; parsing or canonicalizing it fails. Written by generate.py.",
        "canonicalize": CANONICALIZE,
        "refuse": REFUSE,
    },
)
write(
    "payloads.json",
    {
        "_about": "Signed receipt payloads (ADR-018 §2; v2 of ADR-020 §3.6). `valid` ones carry their "
        "RFC 8785 form; each `invalid` one names the first path a checker refuses: `schema` first, "
        "then unknown keys, then missing ones, then values in document order. Written by generate.py.",
        "valid": [{"name": n, "payload": p, "canonical": canonical(p)} for n, p in VALID],
        "invalid": [{"name": n, "payload": p, "path": path} for n, p, path in INVALID],
    },
)
