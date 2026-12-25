"""Two different `Content-Length` values are no framing (RFC 9110 section 8.6; finding P1 of
levyrail-ops #5, 8073635177): the answer is `LevyrailNetworkError`, never the bytes up to the
first value. The same value twice, and a single value, are read as before. Evidence pack
downloads (the file path) and a JSON read (the common path), each through every client."""

from __future__ import annotations

from collections.abc import Callable
from typing import BinaryIO

import pytest

from conftest import ID, KEY, Fake
from levyrail import Client, LevyrailNetworkError, get_public_evidence_pack

PUBLIC_ID = "AbCdEfGhIjKlMnOpQrSt_w"
PACK = b"PK\x03\x04" + b"0123456789"  # 14 bytes
JSON = b'{"ok":true}'


def raw(answer: bytes) -> Callable[[BinaryIO], None]:
    def write(out: BinaryIO) -> None:
        out.write(answer)

    return write


def no_sleep(_ms: float) -> None:
    pass


def client(fake: Fake) -> Client:
    return Client(api_key=KEY, base_url=fake.url, sleep=no_sleep)


def answer(kind: bytes, body: bytes, *lengths: str) -> bytes:
    head = b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: " + kind + b"\r\n"
    for n in lengths:
        head += b"Content-Length: " + n.encode() + b"\r\n"
    return head + b"\r\n" + body


GET: dict[str, Callable[[Fake], object]] = {
    "action": lambda f: client(f).actions.evidence_pack(ID),
    "verification": lambda f: client(f).get_verification_evidence_pack(ID),
    "public": lambda f: get_public_evidence_pack(PUBLIC_ID, base_url=f.url, sleep=no_sleep),
}
each_pack = pytest.mark.parametrize("kind", list(GET))
DIFFERENT = [
    pytest.param(("5", "14"), id="the short one first: a cut pack"),
    pytest.param(("14", "15"), id="the whole one first"),
    pytest.param(("14", "999999999999"), id="a huge second"),
    pytest.param(("14", "+14"), id="a sign is another spelling"),
]


@each_pack
@pytest.mark.parametrize("lengths", DIFFERENT)
def test_a_pack_with_two_different_lengths_is_never_bytes(
    fake: Fake, kind: str, lengths: tuple[str, ...]
) -> None:
    fake.default = raw(answer(b"application/zip", PACK, *lengths))
    with pytest.raises(LevyrailNetworkError) as e:
        GET[kind](fake)
    assert (e.value.outcome_unknown, e.value.attempts) == (False, 3)


@pytest.mark.parametrize(
    "lengths",
    [
        pytest.param(("5", "11"), id="the short one first"),
        pytest.param(("11", "12"), id="the whole one first"),
        pytest.param(("11", "+11"), id="a sign is another spelling"),
    ],
)
def test_a_json_answer_with_two_different_lengths_is_no_answer(
    fake: Fake, lengths: tuple[str, ...]
) -> None:
    fake.default = raw(answer(b"application/json", JSON, *lengths))
    with pytest.raises(LevyrailNetworkError):
        client(fake).actions.get(ID)


@each_pack
def test_the_same_length_twice_or_once_is_read_as_before(fake: Fake, kind: str) -> None:
    for lengths in (("14",), ("14", "14")):
        fake.default = raw(answer(b"application/zip", PACK, *lengths))
        assert GET[kind](fake) == PACK
