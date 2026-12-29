"""verify_evidence_pack under attack. The unit tests pin each refusal one by one and flip every
23rd byte once. Here, the pack's bytes themselves are the attacker:

* every byte of a valid pack flipped three ways, every prefix cut, and seeded two-byte flips: the
  verifier never raises, and a pack it calls valid says exactly what the original said;
* an archive whose directory names one compressed stream many times, a bomb that inflates far
  past the 25 MiB limit from a few KiB, is refused without being inflated; an entry that lies
  inside another entry's data is refused though every file is signed.

TEST KEYS only, made here. Reuses the builders of test_verify_evidence_pack.py."""

from __future__ import annotations

import hashlib
import random
import struct
import sys
import time
import zipfile
import zlib
from io import BytesIO
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).parent))
from test_verify_evidence_pack import (
    FILES,
    SIGNER,
    check,
    entry,
    file_list,
    full_entries,
    manifest_of,
    pack,
    payload_for,
    raw_zip,
    sign,
)

MAX_PACK = 25 * 1024 * 1024
GOOD = pack()


ORIGINAL_VERDICT = check(GOOD)


def says_what_the_original_says(v: Any) -> bool:
    same = v.payload == ORIGINAL_VERDICT.payload and v.files == ORIGINAL_VERDICT.files
    return bool(v.result == "valid" and same)


def test_the_original_is_valid() -> None:
    assert ORIGINAL_VERDICT.result == "valid"


def test_every_byte_flipped_three_ways_never_raises_and_a_pass_says_what_the_original_says() -> (
    None
):
    survivors: list[tuple[int, int]] = []
    for i in range(len(GOOD)):
        for x in (0x01, 0x80, 0xFF):
            mutated = bytearray(GOOD)
            mutated[i] ^= x
            data = bytes(mutated)
            v = check(data)  # must not raise
            if v.result in ("valid", "valid_key_retired"):
                assert says_what_the_original_says(v), (i, x)
                survivors.append((i, x))
                with zipfile.ZipFile(BytesIO(data)) as z:
                    assert {
                        n: z.read(n) for n in z.namelist() if not n.startswith("manifest")
                    } == FILES
    # Only bytes the verifier does not use (times, versions, attributes) may change nothing.
    assert len(survivors) < len(GOOD) * 3 // 10


def test_every_prefix_is_malformed_and_never_a_pass() -> None:
    for cut in range(len(GOOD)):
        assert check(GOOD[:cut]).result == "malformed", cut


def test_seeded_two_byte_flips_never_raise_and_a_pass_says_what_the_original_says() -> None:
    rng = random.Random(20261224)  # noqa: S311  (a seeded test fuzz, not a secret)
    for _ in range(4000):
        mutated = bytearray(GOOD)
        for _ in range(2):
            mutated[rng.randrange(len(mutated))] ^= rng.choice((0x01, 0x10, 0x80, 0xFF))
        data = bytes(mutated)
        v = check(data)
        if v.result in ("valid", "valid_key_retired"):
            assert says_what_the_original_says(v)


def test_a_valid_pack_made_of_other_files_never_passes_for_this_signature() -> None:
    """The signature belongs to the list. Swap in another pack's files, another receipt's list,
    another receipt id: never a pass for this one."""
    other_files = {**FILES, "receipt.json": b'{"id":"y"}'}
    other = pack(files=other_files)
    assert check(other).result == "valid"  # its own signature holds for its own list
    # this pack's signature over the other pack's list and files
    wrong = pack(files=other_files, jws=sign(payload_for(file_list(FILES)), SIGNER))
    assert check(wrong).result == "manifest_mismatch"
    # the list and its signature agree, the files do not: exactly file_mismatch
    assert check(pack(files=other_files, listing=file_list(FILES))).result == "file_mismatch"
    # a signed list for another receipt id is not this receipt's pack
    foreign = pack(
        manifest_over={"receipt_id": "1c7a4d2f-6e1b-4b63-8b6f-3c2a7d4e8fa1"},
        payload=payload_for(file_list(FILES), receipt_id="1c7a4d2f-6e1b-4b63-8b6f-3c2a7d4e8fa1"),
    )
    assert check(foreign).result == "malformed"  # the receipt id of the list is not this pack's
    # this receipt's list, signed for another receipt: the signature is not this pack's
    for over in (
        {"receipt_id": "1c7a4d2f-6e1b-4b63-8b6f-3c2a7d4e8fa1"},
        {"receipt_kind": "verification"},
        {"audience": "public"},
    ):
        signed = pack(payload=payload_for(file_list(FILES), **over))
        assert check(signed).result == "manifest_mismatch", over


def central(name: bytes, method: int, crc: int, csize: int, usize: int, offset: int) -> bytes:
    return (
        struct.pack(
            "<IHHHHHHIIIHHHHHII",
            0x02014B50,
            20,
            20,
            0,
            method,
            0,
            0x21,
            crc,
            csize,
            usize,
            len(name),
            0,
            0,
            0,
            0,
            0,
            offset,
        )  # prettier-ignore
        + name
    )


def local(name: bytes, method: int, crc: int, csize: int, usize: int) -> bytes:
    return (
        struct.pack(
            "<IHHHHHIIIHH", 0x04034B50, 20, 0, method, 0, 0x21, crc, csize, usize, len(name), 0
        )
        + name
    )


def overlapping_bomb(entries: int, each: int) -> bytes:
    """`entries` directory records naming the one local entry (one compressed stream of `each`
    zero bytes); every record after the first names another file than the local header does."""
    raw = bytes(each)
    stream = zlib.compressobj(9, zlib.DEFLATED, -15)
    body = stream.compress(raw) + stream.flush()
    crc = zlib.crc32(raw)
    first = local(b"README.txt", 8, crc, len(body), each) + body
    cd = b""
    for n in range(entries):
        name = b"README.txt" if n == 0 else f"evidence/c{n:04d}.json".encode()
        cd += central(name, 8, crc, len(body), each, 0)
    end = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, entries, entries, len(cd), len(first), 0)
    return first + cd + end


@pytest.mark.parametrize(
    "entries,each", [(200, 1024 * 1024), (3000, 64 * 1024), (50, 20 * 1024 * 1024)]
)
def test_many_records_naming_one_stream_that_inflates_past_the_limit_are_refused_quickly(
    entries: int, each: int
) -> None:
    data = overlapping_bomb(entries, each)
    assert len(data) < MAX_PACK // 50  # a few KiB to a few hundred KiB on the wire
    started = time.monotonic()
    v = check(data)
    assert time.monotonic() - started < 5
    assert v.result == "malformed"


def listed_overlapping_bomb(entries: int, each: int) -> bytes:
    """An unsigned pack whose own list names `entries` files of `each` bytes that all share one
    compressed stream (a list the attacker writes: only a signed list is anyone's word)."""
    raw = bytes(each)
    stream = zlib.compressobj(9, zlib.DEFLATED, -15)
    body = stream.compress(raw) + stream.flush()
    crc, sha = zlib.crc32(raw), hashlib.sha256(raw).hexdigest()
    plain = {k: FILES[k] for k in ("README.txt", "receipt.json", "receipt.jws")}
    names = [f"evidence/c{n:04d}.json" for n in range(entries)]
    listing = [entry(p, b) for p, b in plain.items()]
    listing += [{"path": n, "meaning": "evidence", "size": str(each), "sha256": sha} for n in names]
    listing.sort(key=lambda e: e["path"])
    out, cd = b"", b""
    for name, data in [("manifest.json", manifest_of(listing)), *plain.items()]:
        nb = name.encode()
        cd += central(nb, 0, zlib.crc32(data), len(data), len(data), len(out))
        out += local(nb, 0, zlib.crc32(data), len(data), len(data)) + data
    shared = len(out)
    out += local(names[0].encode(), 8, crc, len(body), each) + body
    for n in names:
        cd += central(n.encode(), 8, crc, len(body), each, shared)
    count = 4 + entries
    end = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, count, count, len(cd), len(out), 0)
    return out + cd + end


@pytest.mark.parametrize("entries", [200, 12])
def test_a_list_naming_many_files_that_share_one_stream_is_refused_without_inflating_it(
    entries: int,
) -> None:
    # 200 x 20 MiB (4 GiB) is refused by the list's own total; 12 x 20 MiB (240 MiB) is under the
    # total, so only the container checks stand between it and a 240 MiB inflation
    data = listed_overlapping_bomb(entries, 20 * 1024 * 1024)
    assert len(data) < 100 * 1024
    started = time.monotonic()
    assert check(data).result == "malformed"
    assert time.monotonic() - started < 5


def end_record(data: bytes) -> tuple[int, int, int]:
    (_, _, _, n, _, size, offset, _) = struct.unpack("<IHHHHIIH", data[-22:])
    return n, size, offset


def test_a_directory_size_that_lies_in_an_otherwise_good_pack_is_malformed() -> None:
    """The directory says one size, the local header another: a reader of the directory and a
    reader of the local headers would see different bytes, so the pack is refused."""
    files = full_entries()
    size = len(files["receipt.json"])
    for lie in (size - 1, size + 1):
        data = bytearray(raw_zip(files))
        at = data.index(b"receipt.json", end_record(bytes(data))[2]) - 46
        struct.pack_into("<II", data, at + 20, lie, lie)
        assert check(bytes(data)).result == "malformed", lie


def signed_zip(files: dict[str, bytes], nested: tuple[str, str] | None) -> bytes:
    """A stored pack with its list and signature right. With `nested` (outer, inner), the data of
    `outer` ends with the whole local entry of `inner`, which the directory names in there."""
    listing = file_list(files)
    entries = {
        "manifest.json": manifest_of(listing),
        "manifest.jws": sign(payload_for(listing), SIGNER).encode(),
        **files,
    }
    out, cd, count = b"", b"", 0
    for name, body in entries.items():
        n, crc, size = name.encode(), zlib.crc32(body), len(body)
        if nested and name == nested[1]:
            at = len(out) - len(local(n, 0, crc, size, size) + body)
        else:
            at = len(out)
            out += local(n, 0, crc, size, size) + body
        cd += central(n, 0, crc, size, size, at)
        count += 1
    end = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, count, count, len(cd), len(out), 0)
    return out + cd + end


def test_an_entry_inside_another_entrys_data_is_malformed_though_every_file_is_signed() -> None:
    inner = b'{"inner":true}'
    crc = zlib.crc32(inner)
    outer = b"x" * 40 + local(b"evidence/b.json", 0, crc, len(inner), len(inner)) + inner
    files = {**FILES, "evidence/a.json": outer, "evidence/b.json": inner}
    assert check(signed_zip(files, None)).result == "valid"  # the same files, one after the other
    assert check(signed_zip(files, ("evidence/a.json", "evidence/b.json"))).result == "malformed"


def test_a_size_in_the_list_that_is_a_number_in_disguise_is_never_a_pass() -> None:
    listing: list[dict[str, Any]] = file_list(FILES)
    for bad in ("01", "+5", "5.0", " 5", "5 ", "\u0665", "0x5", "5e0", "-0"):
        mutated = [{**listing[0], "size": bad}, *listing[1:]]
        assert check(pack(listing=mutated)).result == "malformed", bad
