"""The evidence pack download (docs/api-spec-v1.md section 6.6i, ADR-034 section 4.1), as
packages/sdk-ts/test/evidence-pack-download.test.ts: the bytes as the API sent them, never decoded
or parsed; anything that is not a whole pack is an error, never bytes. Two tenants."""

from __future__ import annotations

import json
import re
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any, BinaryIO

import pytest

from conftest import ID, KEY, Fake, problem
from levyrail import Client, LevyrailError, LevyrailNetworkError, get_public_evidence_pack

KEY_B = "lr_test_efgh5678_" + "B" * 43
ID_B = "01900000-0000-7000-8000-00000000000b"
PUBLIC_ID = "AbCdEfGhIjKlMnOpQrSt_w"
MIB = 1024 * 1024
#: Not valid UTF-8 and with a BOM inside, so a text round trip would change it.
BYTES = bytes([0x50, 0x4B, 3, 4, 0xFF, 0xFE, 0, 0x80, 0xEF, 0xBB, 0xBF])
ZIP = {"Content-Type": "application/zip"}
HEAD = b"HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\n"


def raw(answer: bytes) -> Callable[[BinaryIO], None]:
    """An answer written as it is, framing included; the server then closes the connection."""

    def write(out: BinaryIO) -> None:
        out.write(answer)

    return write


def no_sleep(_ms: float) -> None:
    pass


def client(fake: Fake, key: str = KEY) -> Client:
    return Client(api_key=key, base_url=fake.url, sleep=no_sleep)


#: The three downloads, by name.
GET: dict[str, Callable[[Fake], bytes]] = {
    "action": lambda f: client(f).actions.evidence_pack(ID),
    "verification": lambda f: client(f).get_verification_evidence_pack(ID),
    "public": lambda f: get_public_evidence_pack(PUBLIC_ID, base_url=f.url, sleep=no_sleep),
}
ROUTES = {
    "action": f"/v1/actions/{ID}/evidence-pack",
    "verification": f"/v1/verifications/{ID}/evidence-pack",
    "public": f"/public/receipts/{PUBLIC_ID}/evidence-pack",
}
each_pack = pytest.mark.parametrize("kind", list(GET))


@each_pack
def test_a_pack_is_the_bytes_of_the_answer_unchanged(fake: Fake, kind: str) -> None:
    fake.script((200, BYTES, ZIP))
    pack = GET[kind](fake)
    assert type(pack) is bytes
    assert pack == BYTES
    [req] = fake.seen
    assert (req.method, req.path, req.body) == ("GET", ROUTES[kind], b"")
    assert req.headers["Accept"] == "application/zip, application/problem+json"
    assert "Idempotency-Key" not in req.headers


@each_pack
@pytest.mark.parametrize("size", [3 * MIB, 25 * MIB])
def test_over_1_mib_and_up_to_25_is_read_whole(fake: Fake, kind: str, size: int) -> None:
    big = b"\x07" * (size - 1) + b"\xff"
    fake.script((200, big, {"Content-Type": "Application/Zip; x=1"}))
    assert GET[kind](fake) == big


@each_pack
@pytest.mark.parametrize(
    ("status", "body", "headers"),
    [
        pytest.param(200, b"{}", {"Content-Type": "application/json"}, id="JSON"),
        pytest.param(200, BYTES, {}, id="no content type"),
        pytest.param(200, BYTES, {"Content-Type": "application/zipx"}, id="a longer type"),
        pytest.param(200, b"", ZIP, id="an empty body"),
        pytest.param(204, b"", ZIP, id="no content"),
        pytest.param(201, BYTES, ZIP, id="another success"),
        pytest.param(206, BYTES, ZIP, id="a part of the file"),
        pytest.param(200, BYTES, {**ZIP, "Content-Encoding": "gzip"}, id="encoded bytes"),
    ],
)
def test_what_is_not_a_whole_pack_is_an_error(
    fake: Fake, kind: str, status: int, body: bytes, headers: dict[str, str]
) -> None:
    fake.script((status, body, headers))
    with pytest.raises(LevyrailError) as e:
        GET[kind](fake)
    assert (e.value.status, e.value.code) == (status, "invalid_response")
    assert (e.value.retryable, e.value.outcome_unknown) == (False, False)
    assert len(fake.seen) == 1


@each_pack
def test_over_25_mib_is_not_read_declared_or_not(fake: Fake, kind: str) -> None:
    sent = 0
    stopped = threading.Event()

    def endless(out: BinaryIO) -> None:
        nonlocal sent
        try:
            out.write(HEAD + b"Transfer-Encoding: chunked\r\n\r\n")
            while sent < 200:
                out.write(b"100000\r\n" + b"\x07" * MIB + b"\r\n")
                sent += 1
        except OSError:  # the SDK hung up
            pass
        finally:
            stopped.set()

    fake.script(endless, (200, BYTES, {**ZIP, "Content-Length": str(25 * MIB + 1)}))
    for _ in range(2):
        with pytest.raises(LevyrailError) as e:
            GET[kind](fake)
        assert (e.value.code, e.value.outcome_unknown) == ("invalid_response", False)
    assert stopped.wait(10)
    assert 25 <= sent < 100  # the limit, and what the sockets of this computer buffer
    assert len(fake.seen) == 2


@each_pack
def test_an_error_keeps_the_limit_of_every_answer(fake: Fake, kind: str) -> None:
    big = json.dumps({"code": "not_found", "title": "x" * MIB}).encode()
    fake.script((404, big, {"Content-Type": "application/problem+json"}))
    with pytest.raises(LevyrailError) as e:
        GET[kind](fake)
    assert (e.value.status, e.value.code) == (404, "invalid_response")


@each_pack
@pytest.mark.parametrize(("status", "code"), [(404, "not_found"), (413, "pack_too_large")])
def test_a_problem_is_the_apis_error_and_is_not_sent_again(
    fake: Fake, kind: str, status: int, code: str
) -> None:
    fake.script(problem(status, code, False), (200, BYTES, ZIP))
    with pytest.raises(LevyrailError) as e:
        GET[kind](fake)
    assert (e.value.status, e.value.code, e.value.attempts) == (status, code, 1)
    assert len(fake.seen) == 1


@each_pack
def test_a_redirect_is_refused(fake: Fake, kind: str) -> None:
    fake.script((302, BYTES, {**ZIP, "Location": f"{fake.url}/elsewhere"}), (200, BYTES, ZIP))
    with pytest.raises(LevyrailError) as e:
        GET[kind](fake)
    assert e.value.code == "unexpected_redirect"
    assert len(fake.seen) == 1


@each_pack
def test_a_lost_or_cut_answer_is_asked_for_again_and_no_outcome_is_unknown(
    fake: Fake, kind: str
) -> None:
    cut = (200, BYTES, {**ZIP, "Content-Length": "100"})
    fake.script("drop", cut, (200, BYTES, ZIP))
    assert GET[kind](fake) == BYTES
    assert len(fake.seen) == 3
    with pytest.raises(LevyrailNetworkError) as e:  # nothing answers any more
        GET[kind](fake)
    assert (e.value.outcome_unknown, e.value.attempts) == (False, 3)


@each_pack
@pytest.mark.parametrize(
    "rest",
    [
        pytest.param(b"\r\nPK", id="no length: only the close ends it"),
        pytest.param(b"Content-Length: 9\r\nContent-Length: 9\r\n\r\nPK", id="two lengths"),
        pytest.param(b"Transfer-Encoding: gzip, chunked\r\n\r\n2\r\nPK\r\n0\r\n\r\n", id="gzip"),
        pytest.param(b"Transfer-Encoding: chunked\r\n\r\n9\r\nPK", id="cut inside a chunk"),
        pytest.param(b"Transfer-Encoding: chunked\r\n\r\n2\r\nPK\r\n", id="no last chunk"),
    ],
)
def test_an_answer_whose_end_cannot_be_known_is_never_a_pack(
    fake: Fake, kind: str, rest: bytes
) -> None:
    fake.default = raw(HEAD + b"Connection: close\r\n" + rest)
    with pytest.raises(LevyrailNetworkError) as e:
        GET[kind](fake)
    assert (e.value.outcome_unknown, e.value.attempts) == (False, 3)


@each_pack
def test_a_whole_chunked_pack_is_its_bytes(fake: Fake, kind: str) -> None:
    body = b"%x\r\n%b\r\n0\r\nX-Trailer: 1\r\n\r\n" % (len(BYTES), BYTES)
    head = HEAD + b"Connection: close\r\nContent-Encoding: identity\r\n"
    fake.script(raw(head + b"Transfer-Encoding: chunked\r\n\r\n" + body))
    assert GET[kind](fake) == BYTES


def test_each_client_sends_its_own_key_and_a_public_pack_none(fake: Fake) -> None:
    fake.default = (200, BYTES, ZIP)
    a, b = client(fake), client(fake, KEY_B)
    a.actions.evidence_pack(ID)
    b.actions.evidence_pack(ID_B)
    a.get_verification_evidence_pack(ID)
    b.get_verification_evidence_pack(ID_B)
    assert [(s.path, s.headers["Authorization"]) for s in fake.seen] == [
        (f"/v1/actions/{ID}/evidence-pack", f"Bearer {KEY}"),
        (f"/v1/actions/{ID_B}/evidence-pack", f"Bearer {KEY_B}"),
        (f"/v1/verifications/{ID}/evidence-pack", f"Bearer {KEY}"),
        (f"/v1/verifications/{ID_B}/evidence-pack", f"Bearer {KEY_B}"),
    ]
    GET["public"](fake)
    assert not {h.lower() for h in fake.seen[-1].headers} & {"authorization", "cookie"}


@pytest.mark.parametrize("bad", ["../x", "", "a/b", None])
def test_an_id_is_checked_before_anything_is_sent(fake: Fake, bad: Any) -> None:
    c = client(fake)
    calls: list[Callable[[], bytes]] = [
        lambda: c.actions.evidence_pack(bad),
        lambda: c.get_verification_evidence_pack(bad),
        lambda: get_public_evidence_pack(bad, base_url=fake.url),
    ]
    for call in calls:
        with pytest.raises(ValueError):
            call()
    assert fake.seen == []


def test_the_routes_are_exactly_the_zip_operations_of_the_document(fake: Fake) -> None:
    doc = json.loads(
        (Path(__file__).resolve().parents[3] / "apps/api/openapi.json").read_text("utf-8")
    )
    zips = {
        f"{method.upper()} {re.sub(r'{[a-z_]+}', '{}', path)}"
        for path, item in doc["paths"].items()
        for method, op in item.items()
        if op["responses"].get("200", {}).get("headers", {}).get("Content-Type", {}).get("schema")
        == {"type": "string", "const": "application/zip"}
    }
    fake.default = (200, BYTES, ZIP)
    for get in GET.values():
        get(fake)
    sent = {f"{s.method} {s.path.replace(ID, '{}').replace(PUBLIC_ID, '{}')}" for s in fake.seen}
    assert sent == zips
    assert len(zips) == 3
