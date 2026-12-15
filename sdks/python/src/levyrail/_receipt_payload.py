"""The signed payload of a Levyrail receipt (ADR-018 §2): `levyrail.signed_receipt.v1`, and v2 for
an undo's receipt, which is v1 plus `undoes` (ADR-020 §3.6). The same checks, in the same order and
with the same paths, as the TypeScript SDK (tests/contract/fixtures/signed-receipts/payloads.json).
Standard library only."""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime
from typing import Any

SIGNED_RECEIPT_V1 = "levyrail.signed_receipt.v1"
SIGNED_RECEIPT_V2 = "levyrail.signed_receipt.v2"

# Every pattern is matched with fullmatch and uses ASCII classes only: in Python `$` also matches
# before a final newline and `\d` takes any Unicode digit.
_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
_ISSUER = re.compile(
    rf"(?:https://{_LABEL}(?:\.{_LABEL})*|http://(?:localhost|127\.0\.0\.1))(?::[0-9]{{1,5}})?"
)
_HOST_FORM = re.compile(rf"{_LABEL}(?:\.{_LABEL})+")
_UUID = re.compile("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
_ACTION_TYPE = re.compile(r"[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,63}")
_HASH = re.compile("[0-9a-f]{64}")
_CHECK = re.compile("[a-z][a-z0-9_]{0,63}")
_TIME = re.compile(r"([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})\.[0-9]{3}Z")
_IPV4 = re.compile(r"(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}")

_EXECUTION = ("SUCCEEDED", "FAILED", "UNKNOWN")
_VERIFICATION = ("VERIFIED", "FAILED", "UNKNOWN", "NOT_CHECKED")
_EVIDENCE = ("self_reported", "observed", "verified")
_RESULTS = ("pass", "fail", "unknown")
#: Names that are not on the public internet, whatever their label (spec §6.6).
_LOCAL_SUFFIXES = frozenset(
    {
        "localhost",
        "local",
        "internal",
        "localdomain",
        "lan",
        "home",
        "corp",
        "intranet",
        "test",
        "invalid",
        "example",
    }
)


@dataclass(frozen=True)
class PayloadCheck:
    """`ok` with the payload, or the first path refused and why."""

    ok: bool
    payload: dict[str, Any] | None = None
    path: str | None = None
    problem: str | None = None


class _Bad(Exception):
    def __init__(self, path: str, problem: str) -> None:
        super().__init__(f"{path}: {problem}")
        self.path = path
        self.problem = problem


def _public_ipv4(host: str) -> bool:
    a, b, c, _ = (int(o) for o in host.split("."))
    return not (
        a in (0, 10, 127)
        or a >= 224
        or (a == 100 and 64 <= b <= 127)
        or (a == 169 and b == 254)
        or (a == 172 and 16 <= b <= 31)
        or (a == 192 and b == 0 and c in (0, 2))
        or (a == 192 and b == 168)
        or (a == 198 and b in (18, 19))
        or (a == 198 and b == 51 and c == 100)
        or (a == 203 and b == 0 and c == 113)
    )


def _public_host(host: str) -> bool:
    """The public-host rule of spec §6.6, as the contract's `PublicHost`."""
    if len(host) > 253 or not _HOST_FORM.fullmatch(host):
        return False
    if re.fullmatch(r"[0-9.]+", host):
        return (
            _IPV4.fullmatch(host) is not None
            and all(int(o) <= 255 for o in host.split("."))
            and _public_ipv4(host)
        )
    last = host[host.rfind(".") + 1 :]
    return not re.fullmatch(r"0x[0-9a-f]*|[0-9]+", last) and last not in _LOCAL_SUFFIXES


_INDEX = re.compile(r"0|[1-9][0-9]*")
_MAX_INDEX = 2**32 - 2


def _js_key_order(k: Any) -> tuple[int, int]:
    """Object.keys order: array-index keys first, ascending; then the rest as inserted (sort is
    stable)."""
    if isinstance(k, str) and _INDEX.fullmatch(k) and int(k) <= _MAX_INDEX:
        return (0, int(k))
    return (1, 0)


def _exact(
    v: Any, path: str, required: list[str], optional: tuple[str, ...] = ()
) -> dict[str, Any]:
    if not isinstance(v, dict):
        raise _Bad(path, "not an object")
    for k in sorted(v, key=_js_key_order):
        if k not in required and k not in optional:
            raise _Bad(f"{path}.{k}", "unknown key")
    for k in required:
        if k not in v:
            raise _Bad(f"{path}.{k}", "missing")
    return v


def _text(v: Any, path: str, pattern: re.Pattern[str]) -> str:
    if not isinstance(v, str) or not pattern.fullmatch(v):
        raise _Bad(path, "not the expected form")
    return v


def _one_of(v: Any, path: str, values: tuple[str, ...]) -> str:
    if not isinstance(v, str) or v not in values:
        raise _Bad(path, "not a known value")
    return v


def _time(v: Any, path: str) -> str:
    if not isinstance(v, str):
        raise _Bad(path, "not a UTC time with milliseconds")
    m = _TIME.fullmatch(v)
    if m is None:
        raise _Bad(path, "not a UTC time with milliseconds")
    y, mo, d, h, mi, s = (int(g) for g in m.groups())
    if y == 0:
        raise _Bad(path, "year 0000")
    try:
        datetime(y, mo, d, h, mi, s)
    except ValueError:
        raise _Bad(path, "not a time that exists") from None
    return v


def _order_key(c: dict[str, Any]) -> tuple[str, str, str]:
    # Byte-wise order of the strings (all ASCII): checked_at, then check, then result (ADR-018 §2).
    return (c["checked_at"], c["check"], c["result"])


def _parse(v: Any) -> dict[str, Any]:
    if not isinstance(v, dict):
        raise _Bad("$", "not an object")
    schema = v.get("schema")
    if schema not in (SIGNED_RECEIPT_V1, SIGNED_RECEIPT_V2):
        raise _Bad("$.schema", "not a known schema")
    keys = ["iss", "schema", "action_id", "receipt_version", "type", "snapshot"]
    keys += ["execution", "verification"]
    if schema == SIGNED_RECEIPT_V2:
        keys.append("undoes")
    top = _exact(v, "$", keys, ("target",))
    if len(_text(top["iss"], "$.iss", _ISSUER)) > 8 + 253 + 6:
        raise _Bad("$.iss", "too long")
    _text(top["action_id"], "$.action_id", _UUID)
    rv = top["receipt_version"]
    # bool is an int in Python; a JSON 2.0 is the number 2, as in JavaScript.
    integral = isinstance(rv, int) or (isinstance(rv, float) and rv.is_integer())
    if isinstance(rv, bool) or not integral or not 1 <= rv <= 2**53 - 1:
        raise _Bad("$.receipt_version", "not an integer of at least 1")
    _text(top["type"], "$.type", _ACTION_TYPE)
    _text(_exact(top["snapshot"], "$.snapshot", ["hash"])["hash"], "$.snapshot.hash", _HASH)
    if "target" in top:
        host = _exact(top["target"], "$.target", ["host"])["host"]
        if not isinstance(host, str) or not _public_host(host):
            raise _Bad("$.target.host", "not a public host (spec §6.6)")
    ex = _exact(top["execution"], "$.execution", ["status", "closed_at"])
    if _one_of(ex["status"], "$.execution.status", _EXECUTION) == "UNKNOWN":
        if ex["closed_at"] is not None:
            raise _Bad("$.execution.closed_at", "set while UNKNOWN")
    else:
        _time(ex["closed_at"], "$.execution.closed_at")
    ve = _exact(top["verification"], "$.verification", ["status", "evidence_level", "checks"])
    _one_of(ve["status"], "$.verification.status", _VERIFICATION)
    if ve["evidence_level"] is not None:
        _one_of(ve["evidence_level"], "$.verification.evidence_level", _EVIDENCE)
    checks = ve["checks"]
    if not isinstance(checks, list):
        raise _Bad("$.verification.checks", "not an array")
    for i, c in enumerate(checks):
        p = f"$.verification.checks[{i}]"
        e = _exact(c, p, ["check", "result", "checked_at"])
        _text(e["check"], f"{p}.check", _CHECK)
        _one_of(e["result"], f"{p}.result", _RESULTS)
        _time(e["checked_at"], f"{p}.checked_at")
        if i > 0 and _order_key(checks[i - 1]) > _order_key(e):
            raise _Bad(p, "out of order: checked_at, then check, then result")
    if schema == SIGNED_RECEIPT_V2:
        _text(top["undoes"], "$.undoes", _UUID)
    return top


def check_signed_receipt_payload(value: Any) -> PayloadCheck:
    """Checks that `value` (as `json.loads` gives it) is a v1 or v2 signed payload with exactly its
    own keys and the forms of ADR-018 §2. It does not compare the issuer or the bytes."""
    try:
        return PayloadCheck(ok=True, payload=_parse(value))
    except _Bad as bad:
        return PayloadCheck(ok=False, path=bad.path, problem=bad.problem)
