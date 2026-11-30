"""The default transport against a real server on the loopback interface: an answer is an
answer whatever its status, a redirect is never followed (it would carry the key to another
host), and a refused connection or a slow server is a network failure, not an exception of
``urllib``."""

from __future__ import annotations

import json
import socket
import threading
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
