"""RFC 3339 times as this library reads them, everywhere the same."""

from __future__ import annotations

import re
from datetime import date
from typing import Any

_RFC3339 = re.compile(
    r"([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]+))?"
    r"(?:Z|([+-])([0-9]{2}):([0-9]{2}))"
)
_EPOCH = date(1970, 1, 1).toordinal()


def _rfc3339_ms(t: Any) -> int | None:
    """An RFC 3339 time from 1970 on, as milliseconds (a fraction is cut to milliseconds); None
    when it is not one. The same rule as the TypeScript SDK's `rfc3339Ms`."""
    m = _RFC3339.fullmatch(t) if isinstance(t, str) else None
    if m is None:
        return None
    y, mo, d, h, mi, s = (int(m.group(i)) for i in range(1, 7))
    oh, om = int(m.group(9) or 0), int(m.group(10) or 0)
    try:
        day = date(y, mo, d)
    except ValueError:
        return None
    if y < 1970 or h > 23 or mi > 59 or s > 59 or oh > 23 or om > 59:
        return None
    sign = -1 if m.group(8) == "-" else 1
    frac = int((m.group(7) or "")[:3].ljust(3, "0"))
    days = day.toordinal() - _EPOCH
    return (
        days * 86_400_000 + ((h * 60 + mi) * 60 + s) * 1000 + frac - sign * (oh * 60 + om) * 60_000
    )
