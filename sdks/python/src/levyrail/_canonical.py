"""JSON Canonicalization Scheme (RFC 8785), as the TypeScript SDK makes it (ADR-018 §6). The
Python SDK uses it to compare, never to produce signed bytes. Standard library only."""

from __future__ import annotations

import json
import math
from decimal import Context, Decimal
from typing import Any

#: Nesting deeper than this is refused, as in the TypeScript SDK: a signed payload is four deep.
MAX_DEPTH = 64
_SAFE = 2**53


# repr gives at most 17 digits; a fixed context keeps the caller's precision out of it.
_EXACT = Context(prec=40)


class CanonicalizeError(ValueError):
    """A value that RFC 8785 has no form for."""


def _number(x: float, path: str) -> str:
    """ECMAScript Number::toString (RFC 8785 §3.2.2.3), from the shortest round-trip digits."""
    if not math.isfinite(x):
        raise CanonicalizeError(f"{path}: not a finite number")
    if x == 0:
        return "0"
    sign = "-" if x < 0 else ""
    digits_tuple, exp = _EXACT.normalize(Decimal(repr(abs(x)))).as_tuple()[1:]
    digits = "".join(map(str, digits_tuple))
    k = len(digits)
    n = int(exp) + k  # the position of the decimal point, as ECMAScript counts it
    if k <= n <= 21:
        return sign + digits + "0" * (n - k)
    if 0 < n <= 21:
        return sign + digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return sign + "0." + "0" * -n + digits
    e = n - 1
    mantissa = digits if k == 1 else digits[0] + "." + digits[1:]
    return f"{sign}{mantissa}e{'+' if e > 0 else '-'}{abs(e)}"


def _string(s: str, path: str) -> str:
    # A lone surrogate is not valid Unicode (RFC 8785 §3.2.2.2); json.loads lets one through.
    if any(0xD800 <= ord(c) <= 0xDFFF for c in s):
        raise CanonicalizeError(f"{path}: a lone surrogate")
    # The escapes of ECMAScript: short forms, other controls as lower-case \u00xx, the rest kept.
    return json.dumps(s, ensure_ascii=False)


def _utf16(name: str) -> bytes:
    # Big-endian UTF-16 bytes sort as the code units do (RFC 8785 §3.2.3).
    return name.encode("utf-16-be", "surrogatepass")


def _serialize(v: Any, path: str, depth: int) -> str:
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, int):
        # An IEEE 754 double, as every JSON number is for RFC 8785: a large integer is rounded.
        if -_SAFE < v < _SAFE:
            return int.__repr__(v)  # not str(): a subclass may print itself otherwise
        try:
            return _number(float(v), path)
        except OverflowError:
            raise CanonicalizeError(f"{path}: not a finite number") from None
    if isinstance(v, float):
        return _number(v, path)
    if isinstance(v, str):
        return _string(v, path)
    if depth >= MAX_DEPTH:
        raise CanonicalizeError(f"{path}: nested deeper than {MAX_DEPTH}")
    if isinstance(v, list):
        return (
            "[" + ",".join(_serialize(x, f"{path}[{i}]", depth + 1) for i, x in enumerate(v)) + "]"
        )
    if isinstance(v, dict):
        for k in v:
            if not isinstance(k, str):
                raise CanonicalizeError(f"{path}: a member name that is not a string")
        members = (
            f"{_string(k, path)}:{_serialize(v[k], f'{path}.{k}', depth + 1)}"
            for k in sorted(v, key=_utf16)
        )
        return "{" + ",".join(members) + "}"
    raise CanonicalizeError(f"{path}: {type(v).__name__} is not JSON")


def canonicalize(value: Any) -> str:
    """The RFC 8785 text of `value` (as `json.loads` gives it). Raises `CanonicalizeError`."""
    return _serialize(value, "$", 0)


def canonical_bytes(value: Any) -> bytes:
    """The RFC 8785 bytes of `value` in UTF-8."""
    return canonicalize(value).encode("utf-8")
