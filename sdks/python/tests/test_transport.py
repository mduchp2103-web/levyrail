"""The default transport against a real server on the loopback interface: an answer is an
answer whatever its status, a redirect is never followed (it would carry the key to another
host), and a refused connection or a slow server is a network failure, not an exception of
``urllib``."""

from __future__ import annotations

import http.client
import json
import socket
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest

from levyrail import Client, HttpRequest, LevyrailError, LevyrailNetworkError, TransportError
from levyrail._transport import urllib_transport

ID = "01900000-0000-7000-8000-000000000000"

KEY = "lr_test_abcd1234_" + "A" * 43


@contextmanager
def serve(
    handler: Callable[[BaseHTTPRequestHandler], None],
) -> Iterator[tuple[str, list[dict[str, Any]]]]:
    seen: list[dict[str, Any]] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.handle_any()

        def do_POST(self) -> None:
            self.handle_any()

        def handle_any(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            seen.append(
                {
                    "method": self.command,
                    "path": self.path,
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                    "body": self.rfile.read(length) if length else b"",
                }
            )
            handler(self)

        def log_message(self, format: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}", seen
    finally:
        server.shutdown()
        server.server_close()
        thread.join(5)


def answer(h: BaseHTTPRequestHandler, status: int, body: object, **headers: str) -> None:
    raw = json.dumps(body).encode()
    h.send_response(status)
    h.send_header("Content-Type", "application/json")
    h.send_header("Content-Length", str(len(raw)))
    for name, value in headers.items():
        h.send_header(name.replace("_", "-"), value)
    h.end_headers()
    h.wfile.write(raw)


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def test_a_round_trip_sends_the_key_and_the_body_and_reads_the_json() -> None:
    with serve(lambda h: answer(h, 201, {"action_id": "a"})) as (url, seen):
        result = Client(KEY, base_url=url).actions.propose({"type": "http.request"})
    assert result == {"action_id": "a"}
    (request,) = seen
    assert (request["method"], request["path"]) == ("POST", "/v1/actions")
    assert request["headers"]["authorization"] == f"Bearer {KEY}"
    assert request["headers"]["content-type"] == "application/json"
    assert request["headers"]["idempotency-key"].startswith('"')
    assert json.loads(request["body"]) == {"type": "http.request"}


def test_an_error_status_is_an_answer_with_its_problem_and_headers() -> None:
    problem = {"type": "t", "title": "t", "status": 429, "code": "rate_limited", "retryable": True}
    with (
        serve(lambda h: answer(h, 429, problem, Retry_After="3600")) as (url, _),
        pytest.raises(LevyrailError) as caught,
    ):
        Client(KEY, base_url=url).usage.get()
    assert (caught.value.code, caught.value.retry_after_seconds) == ("rate_limited", 3600)


def test_a_redirect_is_not_followed_and_the_key_goes_nowhere_else() -> None:
    with serve(lambda h: answer(h, 200, {"stolen": True})) as (elsewhere, other):

        def redirect(h: BaseHTTPRequestHandler) -> None:
            h.send_response(302)
            h.send_header("Location", f"{elsewhere}/v1/usage")
            h.send_header("Content-Length", "0")
            h.end_headers()

        with serve(redirect) as (url, _), pytest.raises(LevyrailError) as caught:
            Client(KEY, base_url=url).usage.get()
    # Reversal of an expectation of this unmerged branch (code "unknown"): a redirect is named now.
    assert (caught.value.code, caught.value.status) == ("unexpected_redirect", 302)
    assert other == []  # the second server was never asked


def test_a_refused_connection_is_a_network_failure() -> None:
    with pytest.raises(LevyrailNetworkError) as caught:
        Client(KEY, base_url=f"http://127.0.0.1:{free_port()}", max_retries=0).usage.get()
    assert (caught.value.timed_out, caught.value.outcome_unknown) == (False, False)


def test_a_slow_server_is_a_timeout() -> None:
    release = threading.Event()

    def hold(h: BaseHTTPRequestHandler) -> None:
        release.wait(2)

    with serve(hold) as (url, _):
        client = Client(KEY, base_url=url, timeout_ms=100, max_retries=0)
        with pytest.raises(LevyrailNetworkError) as caught:
            client.actions.cancel(ID)
        release.set()
    assert (caught.value.timed_out, caught.value.outcome_unknown) == (True, True)


def test_a_connection_dropped_mid_answer_is_a_network_failure() -> None:
    def drop(h: BaseHTTPRequestHandler) -> None:
        h.send_response(200)
        h.send_header("Content-Length", "100")
        h.end_headers()
        h.wfile.write(b"{")  # fewer bytes than promised, then close
        h.close_connection = True

    with serve(drop) as (url, _), pytest.raises(LevyrailNetworkError):
        Client(KEY, base_url=url, max_retries=0).usage.get()


def test_a_url_error_says_whether_the_cause_was_a_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    import urllib.error

    from levyrail import _transport

    def failing(reason: BaseException) -> Callable[..., object]:
        def open_(*args: object, **kwargs: object) -> object:
            raise urllib.error.URLError(reason)

        return open_

    request = HttpRequest("GET", "http://127.0.0.1:9/x", {}, None, 1.0)
    monkeypatch.setattr(_transport._OPENER, "open", failing(TimeoutError()))
    with pytest.raises(TransportError) as slow:
        urllib_transport(request)
    assert slow.value.timed_out is True
    monkeypatch.setattr(_transport._OPENER, "open", failing(ConnectionRefusedError()))
    with pytest.raises(TransportError) as refused:
        urllib_transport(request)
    assert refused.value.timed_out is False


def test_the_transport_takes_http_and_https_only() -> None:
    for url in ("file:///etc/passwd", "ftp://host/x", "//host/x"):
        with pytest.raises(ValueError, match="http or https"):
            urllib_transport(HttpRequest("GET", url, {}, None, 1.0))


def test_a_transport_error_names_whether_it_ran_out_of_time() -> None:
    assert "timed out" in str(TransportError(timed_out=True))
    assert "failed" in str(TransportError(timed_out=False))


def test_a_truncated_error_body_is_a_network_failure_with_the_key_handed_back() -> None:
    def truncated(h: BaseHTTPRequestHandler) -> None:
        h.send_response(503)
        h.send_header("Content-Length", "100")
        h.end_headers()
        h.wfile.write(b"short")  # fewer bytes than promised, then close
        h.close_connection = True

    with serve(truncated) as (url, seen):
        client = Client(KEY, base_url=url, max_retries=0)
        with pytest.raises(LevyrailNetworkError) as caught:
            client.actions.propose({"type": "http.request"})
    e = caught.value
    assert (e.outcome_unknown, e.attempts, e.timed_out) == (True, 1, False)
    assert e.idempotency_key is not None
    assert len(seen) == 1


def test_a_truncated_error_body_on_a_read_is_retried() -> None:
    calls = {"n": 0}

    def truncated_then_fine(h: BaseHTTPRequestHandler) -> None:
        calls["n"] += 1
        if calls["n"] == 1:
            h.send_response(503)
            h.send_header("Content-Length", "100")
            h.end_headers()
            h.wfile.write(b"short")
            h.close_connection = True
        else:
            answer(h, 200, {"plan": "free"})

    with serve(truncated_then_fine) as (url, _):
        assert Client(KEY, base_url=url, sleep=lambda _s: None).usage.get() == {"plan": "free"}


def test_an_error_body_that_stalls_is_a_timeout() -> None:
    release = threading.Event()

    def stall(h: BaseHTTPRequestHandler) -> None:
        h.send_response(503)
        h.send_header("Content-Length", "100")
        h.end_headers()
        h.wfile.flush()
        release.wait(3)

    with serve(stall) as (url, _):
        client = Client(KEY, base_url=url, timeout_ms=300, max_retries=0)
        with pytest.raises(LevyrailNetworkError) as caught:
            client.usage.get()
        release.set()
    assert (caught.value.timed_out, caught.value.outcome_unknown) == (True, False)


def test_a_body_that_drips_is_cut_off_at_the_timeout_of_the_whole_request() -> None:
    def drip(h: BaseHTTPRequestHandler) -> None:
        h.send_response(200)
        h.send_header("Content-Length", "40")
        h.end_headers()
        for _ in range(40):
            try:
                h.wfile.write(b" ")
                h.wfile.flush()
            except OSError:
                return
            time.sleep(0.2)

    with serve(drip) as (url, _):
        client = Client(KEY, base_url=url, timeout_ms=500, max_retries=0)
        started = time.monotonic()
        with pytest.raises(LevyrailNetworkError) as caught:
            client.usage.get()
        took = time.monotonic() - started
    assert caught.value.timed_out is True
    assert took < 3  # a per-read timeout would have let it run for 8 s


def test_a_content_length_with_a_unicode_digit_is_not_a_number() -> None:
    # the transport is a function: give it the answer of a server by a stub opener is overkill, so
    # check the reading helper on an object with such a header
    from levyrail._transport import _read_bounded

    class Fake:
        def __init__(self) -> None:
            self.headers = {"Content-Length": "\u00b2"}

        def read1(self, n: int) -> bytes:
            return b""

    assert _read_bounded(Fake(), time.monotonic() + 5) == b""


def test_a_body_over_the_limit_is_read_up_to_one_byte_past_it_and_no_more() -> None:
    from levyrail._transport import MAX_ANSWER_BYTES

    big = b"x" * (MAX_ANSWER_BYTES * 2)

    def huge(h: BaseHTTPRequestHandler) -> None:
        h.send_response(200)
        h.send_header("Content-Length", str(len(big)))
        h.end_headers()
        try:
            h.wfile.write(big)
        except OSError:
            return  # the client stopped reading, as it should

    with serve(huge) as (url, _):
        response = urllib_transport(HttpRequest("GET", f"{url}/v1/usage", {}, None, 10.0))
        assert len(response.body) == MAX_ANSWER_BYTES + 1
        with pytest.raises(LevyrailError) as caught:
            Client(KEY, base_url=url, max_retries=0).usage.get()
    assert caught.value.code == "invalid_response"


class _Stub:
    """A response of a given Content-Length whose body is read in the sizes asked for."""

    def __init__(self, content_length: str | None, body: bytes) -> None:
        self.headers = {} if content_length is None else {"Content-Length": content_length}
        self._body = body

    def read1(self, n: int) -> bytes:
        chunk, self._body = self._body[:n], self._body[n:]
        return chunk


def test_the_read_stops_exactly_one_byte_past_the_limit_even_when_the_chunks_line_up() -> None:
    from levyrail._transport import MAX_ANSWER_BYTES, _read_bounded

    body = _Stub(None, b"x" * (MAX_ANSWER_BYTES + 5000))
    assert len(_read_bounded(body, time.monotonic() + 5)) == MAX_ANSWER_BYTES + 1


def test_only_ascii_digits_make_a_content_length() -> None:
    from levyrail._transport import _read_bounded

    # 99 in Arabic-Indic digits: not a Content-Length, so the body that ended is not "truncated"
    assert _read_bounded(_Stub("\u0669\u0669", b"hello"), time.monotonic() + 5) == b"hello"
    with pytest.raises(http.client.IncompleteRead):
        _read_bounded(_Stub("99", b"hello"), time.monotonic() + 5)
