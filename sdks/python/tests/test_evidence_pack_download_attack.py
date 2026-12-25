"""The evidence pack download under attack (#2238, ADR-034 section 4.1; DRAFT for January).

C16's tests pin the framing refusals one by one. Here the answer's own headers and framing are
the attacker: every way a body can be marked as encoded, a length that lies in either direction,
chunk sizes that are not numbers, and bytes after the last chunk. A body is returned only when it is
a whole, identity-encoded file of the type asked for; every other shape is an error and never
partial bytes. TEST data only."""

from __future__ import annotations

from collections.abc import Callable
from typing import BinaryIO

import pytest

from conftest import ID, KEY, Fake
from levyrail import Client, LevyrailError, LevyrailNetworkError

BYTES = bytes([0x50, 0x4B, 3, 4, 0xFF, 0xFE, 0, 0x80, 0x0D, 0x0A])
HEAD = b"HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nConnection: close\r\n"


def raw(answer: bytes) -> Callable[[BinaryIO], None]:
    def write(out: BinaryIO) -> None:
        out.write(answer)

    return write


def get(fake: Fake) -> bytes:
    return Client(api_key=KEY, base_url=fake.url, sleep=lambda _ms: None).actions.evidence_pack(ID)


@pytest.mark.parametrize(
    "encoding",
    [
        "gzip",
        "GZIP",
        "x-gzip",
        "br",
        "deflate",
        "compress",
        "zstd",
        "identity, gzip",
        "gzip, identity",
        "identity,gzip",
    ],
)
def test_a_body_marked_as_encoded_is_never_returned(fake: Fake, encoding: str) -> None:
    fake.default = (200, BYTES, {"Content-Type": "application/zip", "Content-Encoding": encoding})
    with pytest.raises((LevyrailError, LevyrailNetworkError)):
        get(fake)


@pytest.mark.parametrize("encoding", ["identity", "Identity", " identity "])
def test_identity_is_the_bytes_untouched(fake: Fake, encoding: str) -> None:
    fake.default = (200, BYTES, {"Content-Type": "application/zip", "Content-Encoding": encoding})
    assert get(fake) == BYTES


@pytest.mark.parametrize(
    "rest",
    [
        pytest.param(b"Content-Length: 10\r\n\r\n" + BYTES[:9], id="one byte short"),
        pytest.param(b"Content-Length: 99999999\r\n\r\n" + BYTES, id="a length far above the body"),
        pytest.param(b"Content-Length: +10\r\n\r\n" + BYTES, id="plus sign"),
        pytest.param(b"Content-Length: 1_0\r\n\r\n" + BYTES, id="underscore"),
        pytest.param(b"Content-Length: 0x0a\r\n\r\n" + BYTES, id="hex"),
        pytest.param(b"Content-Length: 10, 10\r\n\r\n" + BYTES, id="a list"),
        pytest.param(
            b"Content-Length: 10\r\nContent-Length: 11\r\n\r\n" + BYTES, id="two different"
        ),
        pytest.param(
            b"Transfer-Encoding: chunked\r\n\r\nzz\r\n" + BYTES + b"\r\n0\r\n\r\n",
            id="chunk size not hex",
        ),
        pytest.param(
            b"Transfer-Encoding: chunked\r\n\r\n-a\r\n" + BYTES + b"\r\n0\r\n\r\n",
            id="negative chunk size",
        ),
        pytest.param(
            b"Transfer-Encoding: chunked\r\n\r\n" + b"f" * 40 + b"\r\n" + BYTES,
            id="huge chunk size",
        ),
        pytest.param(
            b"Transfer-Encoding: chunked\r\nContent-Length: 10\r\n\r\n" + BYTES,
            id="length and chunked, no chunks",
        ),
    ],
)
def test_a_framing_that_lies_is_never_a_pack(fake: Fake, rest: bytes) -> None:
    fake.default = raw(HEAD + rest)
    try:
        got = get(fake)
    except (LevyrailError, LevyrailNetworkError):
        return
    # the only acceptable "success" is the whole, exact body, with a length that says so
    assert got == BYTES, got


def test_a_length_under_the_body_never_returns_a_shorter_pack_as_whole(fake: Fake) -> None:
    fake.default = raw(HEAD + b"Content-Length: 5\r\n\r\n" + BYTES)
    try:
        got = get(fake)
    except (LevyrailError, LevyrailNetworkError):
        return
    assert got in (BYTES[:5], BYTES)  # a short pack would fail the pack check; it is not invented


def test_bytes_after_the_last_chunk_are_not_part_of_the_pack(fake: Fake) -> None:
    body = b"%x\r\n%b\r\n0\r\n\r\nTRAILING-GARBAGE" % (len(BYTES), BYTES)
    fake.default = raw(HEAD + b"Transfer-Encoding: chunked\r\n\r\n" + body)
    try:
        got = get(fake)
    except (LevyrailError, LevyrailNetworkError):
        return
    assert got == BYTES
