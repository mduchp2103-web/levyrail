"""verify_evidence_pack: the ZIP container must say one thing to every reader (independent tester,
finding T15). The verifier reads the central directory. A reader that walks the local headers
(a streaming unzip, `bsdtar` on a pipe, Java's ZipInputStream) must see the same files, so a pack
the verifier calls `valid` has to hold exactly its entries, back to back, from byte 0 to the
directory, each local header agreeing with the directory. TEST KEYS only."""

from __future__ import annotations

import struct
import sys
import zlib
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
from test_evidence_pack_attack import GOOD, local
from test_verify_evidence_pack import check

REFUSED = ("malformed", "file_mismatch", "manifest_mismatch")
DECOY = b'{"id":"decoy"}'
DECOY_ENTRY = local(b"receipt.json", 0, zlib.crc32(DECOY), len(DECOY), len(DECOY)) + DECOY


def end_record(data: bytes) -> tuple[int, int, int]:
    (_, _, _, n, _, size, offset, _) = struct.unpack("<IHHHHIIH", data[-22:])
    return n, size, offset


def with_gap(gap: bytes) -> bytes:
    """`gap` between the last local entry and the central directory; offsets kept consistent."""
    n, size, offset = end_record(GOOD)
    end = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, n, n, size, offset + len(gap), 0)
    return GOOD[:offset] + gap + GOOD[offset:-22] + end


def test_the_original_is_valid() -> None:
    assert check(GOOD).result == "valid"


def test_bytes_before_the_first_entry_are_refused() -> None:
    assert check(b"J" * 32 + GOOD).result in REFUSED
    assert check(DECOY_ENTRY + GOOD).result in REFUSED  # a decoy a streaming reader meets first


def test_bytes_between_the_last_entry_and_the_directory_are_refused() -> None:
    assert check(with_gap(DECOY_ENTRY)).result in REFUSED
    assert check(with_gap(b"\x00")).result in REFUSED


@pytest.mark.parametrize(
    "field,at,size",
    [
        ("crc", 14, 4),
        ("compressed size", 18, 4),
        ("size", 22, 4),
        ("method", 8, 2),
        ("flags", 6, 2),
    ],
)
def test_a_local_header_that_disagrees_with_the_directory_is_refused(
    field: str, at: int, size: int
) -> None:
    mutated = bytearray(GOOD)
    mutated[at] ^= 0x01
    assert check(bytes(mutated)).result in REFUSED, field
    assert size in (2, 4)
