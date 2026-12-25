"""verify_evidence_pack: the ZIP container must say one thing to every reader. The verifier reads
the central directory. A reader that walks the local headers (a streaming unzip, `bsdtar` on a
pipe, Java's ZipInputStream) must see the same files, so a pack the verifier calls `valid` has to
hold exactly its entries, back to back, from byte 0 to the directory, each local header agreeing
with the directory (ADR-034 §4.2: anything else is `malformed`). TEST KEYS only."""

from __future__ import annotations

import struct
import sys
import zlib
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
from test_evidence_pack_attack import GOOD, end_record, local
from test_verify_evidence_pack import check

DECOY = b'{"id":"decoy"}'
DECOY_ENTRY = local(b"receipt.json", 0, zlib.crc32(DECOY), len(DECOY), len(DECOY)) + DECOY


def with_gap(gap: bytes) -> bytes:
    """`gap` between the last local entry and the central directory; offsets kept consistent."""
    n, size, offset = end_record(GOOD)
    end = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, n, n, size, offset + len(gap), 0)
    return GOOD[:offset] + gap + GOOD[offset:-22] + end


def insert_at(data: bytes, at: int, blob: bytes) -> bytes:
    """`blob` inserted at byte `at` of the local entries, with every offset after it kept
    consistent (the directory's local offsets and the end record's), so the ZIP is well formed for
    a reader that follows the directory: only the bytes that no directory record names are new."""
    n, size, offset = end_record(data)
    central = bytearray(data[offset : offset + size])
    i = 0
    for _ in range(n):
        nlen, elen, clen = struct.unpack_from("<3H", central, i + 28)
        (loff,) = struct.unpack_from("<I", central, i + 42)
        if loff >= at:
            struct.pack_into("<I", central, i + 42, loff + len(blob))
        i += 46 + nlen + elen + clen
    end = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, n, n, size, offset + len(blob), 0)
    return data[:at] + blob + data[at:offset] + bytes(central) + end


def entry_starts(data: bytes) -> list[int]:
    n, _, offset = end_record(data)
    out: list[int] = []
    i = offset
    for _ in range(n):
        nlen, elen, clen = struct.unpack_from("<3H", data, i + 28)
        out.append(struct.unpack_from("<I", data, i + 42)[0])
        i += 46 + nlen + elen + clen
    return out


def test_the_helper_changes_nothing_when_it_inserts_nothing() -> None:
    assert insert_at(GOOD, 0, b"") == GOOD
    assert check(insert_at(GOOD, 0, b"")).result == "valid"


@pytest.mark.parametrize(
    "blob", [b"J" * 32, DECOY_ENTRY, b"\x00"], ids=["junk", "decoy", "one byte"]
)
def test_bytes_that_no_directory_record_names_are_refused_wherever_they_sit(blob: bytes) -> None:
    """Before the first entry, between two entries and after the last, with the directory's offsets
    kept consistent: a reader of the directory shows the same files, a reader of the local headers
    does not. The cases further down change bytes without fixing the offsets."""
    starts = entry_starts(GOOD)
    assert len(starts) >= 2 and starts[0] == 0
    for at in [0, *starts[1:], end_record(GOOD)[2]]:
        forged = insert_at(GOOD, at, blob)
        assert check(forged).result == "malformed", at


def test_the_original_is_valid() -> None:
    assert check(GOOD).result == "valid"


def test_bytes_before_the_first_entry_are_refused() -> None:
    assert check(b"J" * 32 + GOOD).result == "malformed"
    assert check(DECOY_ENTRY + GOOD).result == "malformed"  # a decoy a streaming reader meets first


def test_bytes_between_the_last_entry_and_the_directory_are_refused() -> None:
    assert check(with_gap(DECOY_ENTRY)).result == "malformed"
    assert check(with_gap(b"\x00")).result == "malformed"


@pytest.mark.parametrize(
    "field,at",
    [
        ("need", 4),
        ("flags", 6),
        ("method", 8),
        ("crc", 14),
        ("compressed size", 18),
        ("size", 22),
        ("name length", 26),
        ("extra length", 28),
        ("name", 30),
    ],
)
def test_a_local_header_that_disagrees_with_the_directory_is_refused(field: str, at: int) -> None:
    """Each field of the local header of every entry, one bit changed."""
    for start in entry_starts(GOOD):
        mutated = bytearray(GOOD)
        mutated[start + at] ^= 0x01
        assert check(bytes(mutated)).result == "malformed", (field, start)
