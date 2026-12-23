"""The ERC-8021 suffix that may follow a Base anchor record (ADR-035 §5, amending ADR-023 §4.2 and
§5.1). After the 44-byte `LRA1` record, the transaction's data is either nothing or exactly one
well-formed Schema 2 suffix that ends the data:

    CBOR map ‖ its length (2 bytes, big-endian) ‖ schema id 0x02 ‖ 0x8021 eight times

The suffix must start right after the record, so two suffixes, garbage before a suffix and garbage
after one are all refused. Its codes are not checked: a suffix attributes, it proves nothing. The
reader is lenient where RFC 8949 is strict but nothing is at stake (non-minimal lengths, unknown
keys with any value): the record is compared exactly. The
same rule as packages/sdk-ts/src/anchor/erc8021.ts; tests/contract/vectors/anchor-suffix.json holds
the cases. Standard library only."""

from __future__ import annotations

import re
from typing import Any

_MARKER = "8021" * 8
_MAX_DEPTH = 16
_HEX = re.compile(r"(?:[0-9a-f]{2})*")


class _Malformed(Exception):
    pass


_Item = tuple[str, Any]


def _item(b: bytes, pos: int, depth: int) -> tuple[_Item, int]:
    """One definite-length CBOR item (RFC 8949) at `pos`, and where it ends."""
    if depth > _MAX_DEPTH or pos >= len(b):
        raise _Malformed
    head = b[pos]
    major, info = head >> 5, head & 31
    p = pos + 1
    if info < 24:
        arg = info
    elif info <= 27:
        size = 1 << (info - 24)
        if p + size > len(b):
            raise _Malformed
        arg = int.from_bytes(b[p : p + size], "big")
        p += size
    else:  # reserved values and indefinite lengths
        raise _Malformed

    def count() -> int:
        if arg > len(b) - p:
            raise _Malformed
        return arg

    if major in (0, 1):
        return ("other", None), p
    if major == 2:
        return ("other", None), p + count()
    if major == 3:
        n = count()
        try:
            text = b[p : p + n].decode("utf-8", errors="strict")
        except UnicodeDecodeError as e:
            raise _Malformed from e
        return ("text", text), p + n
    if major == 4:
        n = count()
        items: list[_Item] = []
        for _ in range(n):
            it, p = _item(b, p, depth + 1)
            items.append(it)
        return ("array", items), p
    if major == 5:
        n = count()
        entries: list[tuple[_Item, _Item]] = []
        for _ in range(n):
            k, p = _item(b, p, depth + 1)
            v, p = _item(b, p, depth + 1)
            entries.append((k, v))
        return ("map", entries), p
    if major == 6:
        _, end = _item(b, p, depth + 1)
        return ("other", None), end
    return ("other", None), p


def _is_schema2_map(top: _Item) -> bool:
    """Text keys, each once; `a` and `w` texts; `s` an array of texts."""
    kind, entries = top
    if kind != "map":
        return False
    keys: set[str] = set()
    for (kk, kv), (vk, vv) in entries:
        if kk != "text" or kv in keys:
            return False
        keys.add(kv)
        if kv in ("a", "w") and vk != "text":
            return False
        if kv == "s" and (vk != "array" or any(i[0] != "text" for i in vv)):
            return False
    return True


def is_erc8021_suffix(tail: str) -> bool:
    """Whether `tail` (lower-case hex, no 0x) is exactly one well-formed Schema 2 suffix, from its
    first byte to its last."""
    if _HEX.fullmatch(tail) is None or not tail.endswith(_MARKER):
        return False
    b = bytes.fromhex(tail)
    end = len(b) - len(_MARKER) // 2
    if end < 3 or b[end - 1] != 2:
        return False
    size = (b[end - 3] << 8) | b[end - 2]
    # the map fills everything before its length: nothing may sit between the record and it
    if end - 3 != size:
        return False
    try:
        top, stop = _item(b[:size], 0, 0)
    except _Malformed:
        return False
    return stop == size and _is_schema2_map(top)


def anchor_data_holds(data: str, record: str) -> bool:
    """Whether a Base transaction's data holds `record` (from `evm_anchor_data`): the record alone,
    or the record followed by exactly one ERC-8021 suffix (ADR-035 §5). Lower-case 0x hex."""
    return data == record or (data.startswith(record) and is_erc8021_suffix(data[len(record) :]))
