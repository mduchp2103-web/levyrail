"""The signed payload of a verification receipt (ADR-032 §3.6): `levyrail.verification_receipt.v1`,
exactly the 18 keys of the table there and the forms of ADR-018 §2 (strings and `null` only: this
schema holds no number), the same checks in the same order as the TypeScript SDK. It holds no
`policy`, `approval`, `execution` or `cost`: Levyrail authorised and ran nothing. Standard library
only."""

from __future__ import annotations

import re
from typing import Any

from levyrail._receipt_payload import (
    _ACTION_TYPE,
    _CHECK,
    _HASH,
    _ISSUER,
    _RESULTS,
    _UUID,
    PayloadCheck,
    _Bad,
    _exact,
    _one_of,
    _order_key,
    _text,
    _time,
)

VERIFICATION_RECEIPT_V1 = "levyrail.verification_receipt.v1"

_VERDICTS = ("VERIFIED", "MISMATCH", "NOT_FOUND", "PENDING", "UNVERIFIABLE")
_MATCHED_BY = ("reported", "search")
_TIERS = ("lite", "full")
#: The connector provider label: the part of a type before its dot, in the same form.
_PROVIDER = re.compile("[a-z][a-z0-9_]{0,31}")

_KEYS = [
    "iss",
    "schema",
    "verification_id",
    "type",
    "provider",
    "object_sha256",
    "since",
    "since_by",
    "expected_sha256",
    "verdict",
    "code",
    "checks",
    "matched_by",
    "failed",
    "external_sha256",
    "duplicate_of",
    "rechecks_of",
    "tier",
]


def _maybe(v: Any, path: str, pattern: re.Pattern[str]) -> None:
    if v is not None:
        _text(v, path, pattern)


def _parse(v: Any) -> dict[str, Any]:
    if not isinstance(v, dict):
        raise _Bad("$", "not an object")
    if v.get("schema") != VERIFICATION_RECEIPT_V1:
        raise _Bad("$.schema", "not a known schema")
    top = _exact(v, "$", _KEYS)
    if len(_text(top["iss"], "$.iss", _ISSUER)) > 8 + 253 + 6:
        raise _Bad("$.iss", "too long")
    _text(top["verification_id"], "$.verification_id", _UUID)
    _text(top["type"], "$.type", _ACTION_TYPE)
    _text(top["provider"], "$.provider", _PROVIDER)
    _text(top["object_sha256"], "$.object_sha256", _HASH)
    _time(top["since"], "$.since")
    if top["since_by"] != "caller":
        raise _Bad("$.since_by", "not the fixed marker `caller`")
    _text(top["expected_sha256"], "$.expected_sha256", _HASH)
    verdict = _one_of(top["verdict"], "$.verdict", _VERDICTS)
    # The judge's code decided every verdict but VERIFIED, and only VERIFIED has none (§3.3).
    if verdict == "VERIFIED":
        if top["code"] is not None:
            raise _Bad("$.code", "set while VERIFIED")
    else:
        _text(top["code"], "$.code", _CHECK)
    checks = top["checks"]
    if not isinstance(checks, list):
        raise _Bad("$.checks", "not an array")
    for i, c in enumerate(checks):
        p = f"$.checks[{i}]"
        e = _exact(c, p, ["check", "result", "checked_at"])
        _text(e["check"], f"{p}.check", _CHECK)
        _one_of(e["result"], f"{p}.result", _RESULTS)
        _time(e["checked_at"], f"{p}.checked_at")
        if i > 0 and _order_key(checks[i - 1]) > _order_key(e):
            raise _Bad(p, "out of order: checked_at, then check, then result")
    # `null` only when nothing was matched, which is never the case for VERIFIED.
    if top["matched_by"] is None:
        if verdict == "VERIFIED":
            raise _Bad("$.matched_by", "null while VERIFIED")
    else:
        _one_of(top["matched_by"], "$.matched_by", _MATCHED_BY)
    _maybe(top["failed"], "$.failed", _CHECK)
    _maybe(top["external_sha256"], "$.external_sha256", _HASH)
    _maybe(top["duplicate_of"], "$.duplicate_of", _UUID)
    _maybe(top["rechecks_of"], "$.rechecks_of", _UUID)
    _one_of(top["tier"], "$.tier", _TIERS)
    return top


def check_verification_receipt_payload(value: Any) -> PayloadCheck:
    """Checks that `value` (as `json.loads` gives it) is a `levyrail.verification_receipt.v1`
    payload with exactly its own keys and the forms of ADR-032 §3.6 and ADR-018 §2. It does not
    compare the issuer, the id or the bytes."""
    try:
        return PayloadCheck(ok=True, payload=_parse(value))
    except _Bad as bad:
        return PayloadCheck(ok=False, path=bad.path, problem=bad.problem)
