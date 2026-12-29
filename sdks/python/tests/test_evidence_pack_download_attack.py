"""The evidence pack download under attack (ADR-034 §4.1).

The unit tests pin the framing refusals one by one. Here the answer's own headers and framing are
the attacker: every way a body can be marked as encoded, a length that lies in either direction,
chunk sizes that are not numbers, and bytes after the last chunk. A body is returned only when it
is an identity-encoded file of the type asked for, on a 200; a framing that is certainly wrong (a
length above the body, two different lengths, a chunk size that is no number) is an error and never
bytes; a length below the body gives the declared bytes and no more. A few framings are read
leniently today (a sign or an underscore in a length); those cases accept the whole body or an
error and are not pinned to one answer. TEST data only."""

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
    with pytest.raises(LevyrailError) as e:
        get(fake)
    assert e.value.code == "invalid_response"  # as the merged test of what is not a whole pack
    assert len(fake.seen) == 1  # an answer that is refused is not asked for again


@pytest.mark.parametrize("encoding", ["identity", "Identity", " identity "])
def test_identity_is_the_bytes_untouched(fake: Fake, encoding: str) -> None:
    fake.default = (200, BYTES, {"Content-Type": "application/zip", "Content-Encoding": encoding})
    assert get(fake) == BYTES


@pytest.mark.parametrize(
    "rest",
    [
        pytest.param(b"Content-Length: 10\r\n\r\n" + BYTES[:9], id="one byte short"),
        pytest.param(b"Content-Length: 0x0a\r\n\r\n" + BYTES, id="hex"),
        pytest.param(b"Content-Length: -1\r\n\r\n" + BYTES, id="negative"),
        pytest.param(b"Content-Length: \r\n\r\n" + BYTES, id="empty"),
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
        pytest.param(
            b"Content-Length: 10\r\nContent-Length: 11\r\n\r\n" + BYTES,
            id="two lengths, first right",
        ),
        pytest.param(
            b"Content-Length: 5\r\nContent-Length: 10\r\n\r\n" + BYTES,
            id="two lengths, first short",
        ),
    ],
)
def test_a_framing_that_lies_is_a_network_error_never_bytes(fake: Fake, rest: bytes) -> None:
    """The end of the body cannot be known: README, `LevyrailNetworkError`, never bytes."""
    fake.default = raw(HEAD + rest)
    with pytest.raises(LevyrailNetworkError) as e:
        get(fake)
    assert e.value.outcome_unknown is False  # a read is safe to repeat
    assert len(fake.seen) == 3  # the attempts of the retry policy; no bytes are kept from any


def test_a_length_far_above_the_limit_is_refused_as_too_large_after_one_request(
    fake: Fake,
) -> None:
    fake.default = raw(HEAD + b"Content-Length: 99999999\r\n\r\n" + BYTES)
    with pytest.raises(LevyrailError) as e:
        get(fake)
    assert e.value.code == "invalid_response"  # over 25 MiB (ADR-034 §4.1)
    assert len(fake.seen) == 1


@pytest.mark.parametrize(
    "rest",
    [
        pytest.param(b"Content-Length: +10\r\n\r\n" + BYTES, id="plus sign"),
        pytest.param(b"Content-Length: 1_0\r\n\r\n" + BYTES, id="underscore"),
        pytest.param(b"Content-Length: 10, 10\r\n\r\n" + BYTES, id="a list of the same value"),
    ],
)
def test_lengths_that_are_read_leniently_never_give_a_part(fake: Fake, rest: bytes) -> None:
    """Today the SDK reads `+10` and `1_0` as 10 and refuses a list of the same value. The cases
    only require that the body is whole or the answer an error, and do not pin either. (RFC 9110
    section 8.6 says a sign or an underscore make the length invalid.)"""
    fake.default = raw(HEAD + rest)
    try:
        got = get(fake)
    except (LevyrailError, LevyrailNetworkError):
        return
    assert got == BYTES, got


def test_nothing_past_the_declared_length_is_returned(fake: Fake) -> None:
    fake.default = raw(HEAD + b"Content-Length: 5\r\n\r\n" + BYTES)
    try:
        got = get(fake)
    except (LevyrailError, LevyrailNetworkError):
        return
    assert got == BYTES[:5]  # the 5 bytes the answer declares, and not a byte more


def test_bytes_after_the_last_chunk_are_not_part_of_the_pack(fake: Fake) -> None:
    body = b"%x\r\n%b\r\n0\r\n\r\nTRAILING-GARBAGE" % (len(BYTES), BYTES)
    fake.default = raw(HEAD + b"Transfer-Encoding: chunked\r\n\r\n" + body)
    try:
        got = get(fake)
    except (LevyrailError, LevyrailNetworkError):
        return
    assert got == BYTES


@pytest.mark.parametrize("status", [400, 401, 403, 404, 409, 413, 429, 500, 502, 503])
def test_a_zip_on_an_error_status_is_never_a_pack(fake: Fake, status: int) -> None:
    fake.default = (status, BYTES, {"Content-Type": "application/zip"})
    with pytest.raises(LevyrailError) as e:
        get(fake)
    assert e.value.status == status


@pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
@pytest.mark.parametrize("scheme", ["http", "https"])
def test_a_redirect_is_refused_and_the_key_goes_nowhere_else(
    fake: Fake, status: int, scheme: str
) -> None:
    other = fake.url.replace("http://127.0.0.1", scheme + "://localhost") + "/x"
    first = (status, BYTES, {"Content-Type": "application/zip", "Location": other})
    fake.script(first, (200, BYTES, {"Content-Type": "application/zip"}))
    with pytest.raises(LevyrailError) as e:
        get(fake)
    assert e.value.code == "unexpected_redirect"
    assert [s.headers["Authorization"] for s in fake.seen] == [f"Bearer {KEY}"]


@pytest.mark.parametrize(
    "kind", ["text/html", "application/octet-stream", "application/problem+json", ""]
)
def test_a_200_that_is_not_a_zip_is_never_a_pack(fake: Fake, kind: str) -> None:
    headers = {"Content-Type": kind} if kind else {}
    fake.default = (200, BYTES, headers)
    with pytest.raises(LevyrailError) as e:
        get(fake)
    assert e.value.code == "invalid_response"


def test_each_client_sends_only_its_own_key(fake: Fake) -> None:
    other = "lr_test_zzzz9999_" + "Z" * 43
    fake.default = (200, BYTES, {"Content-Type": "application/zip"})
    mine = Client(api_key=KEY, base_url=fake.url, sleep=lambda _ms: None)
    theirs = Client(api_key=other, base_url=fake.url, sleep=lambda _ms: None)
    assert mine.actions.evidence_pack(ID) == BYTES
    assert theirs.actions.evidence_pack(ID) == BYTES
    assert [s.headers["Authorization"] for s in fake.seen] == [f"Bearer {KEY}", f"Bearer {other}"]


def test_a_cut_answer_then_a_whole_one_gives_exactly_the_second_body(fake: Fake) -> None:
    """The README: a retry starts again from the first byte; nothing of the cut answer is kept."""
    whole = HEAD + b"Content-Length: 10\r\n\r\n" + BYTES
    fake.script(raw(whole[:-3]), raw(whole))
    assert get(fake) == BYTES
    assert len(fake.seen) == 2


@pytest.mark.parametrize(
    "rest",
    [
        pytest.param(b"Content-Length: 10\r\n\r\n" + BYTES, id="a length"),
        pytest.param(
            b"Transfer-Encoding: chunked\r\n\r\n" + b"a\r\n" + BYTES + b"\r\n0\r\n\r\n",
            id="chunks",
        ),
    ],
)
def test_the_control_of_the_framing_cases_is_a_whole_body(fake: Fake, rest: bytes) -> None:
    fake.default = raw(HEAD + rest)
    assert get(fake) == BYTES
    assert len(fake.seen) == 1
