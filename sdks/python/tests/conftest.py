"""A fake API: a local HTTP server in a thread that answers from a script and keeps what it saw."""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, BinaryIO

import pytest

KEY = "lr_test_abcd1234_" + "A" * 43
ID = "01900000-0000-7000-8000-000000000000"


@dataclass
class Seen:
    method: str
    path: str
    headers: dict[str, str]
    body: bytes


#: A reply: (status, body, headers), "drop" (no answer), "hang", or a writer of the raw answer.
Reply = tuple[int, bytes, dict[str, str]] | str | Callable[[BinaryIO], None]


def reply(status: int = 200, body: object = None, **headers: str) -> Reply:
    if body is None:
        body = b"" if status == 204 else {}
    raw = body if isinstance(body, bytes) else json.dumps(body).encode()
    return status, raw, {"Content-Type": "application/json", **headers}


def problem(status: int, code: str, retryable: bool, **extra: object) -> Reply:
    doc = {"type": f"urn:p:{code}", "title": code, "status": status, "code": code}
    raw = json.dumps({**doc, "retryable": retryable, **extra}).encode()
    return status, raw, {"Content-Type": "application/problem+json"}


@dataclass
class Fake:
    url: str
    replies: list[Reply] = field(default_factory=list)
    seen: list[Seen] = field(default_factory=list)
    #: What is answered once the script is done: by default, nothing.
    default: Reply = "drop"

    def script(self, *replies: Reply) -> None:
        self.replies[:] = replies


@pytest.fixture
def fake() -> Iterator[Fake]:
    state = Fake("")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args: Any) -> None:
            pass

        def _answer(self) -> None:
            n = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(n)
            state.seen.append(Seen(self.command, self.path, dict(self.headers.items()), body))
            r = state.replies.pop(0) if state.replies else state.default
            self.close_connection = True
            if r == "drop":
                return
            if r == "hang":
                time.sleep(0.5)
                return
            if callable(r):
                r(self.wfile)  # type: ignore[arg-type]
                return
            assert isinstance(r, tuple)
            status, raw, headers = r
            self.send_response_only(status)
            for k, v in headers.items():
                self.send_header(k, v)
            if "Content-Length" not in headers and status != 204:
                self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        do_GET = do_POST = do_PUT = do_DELETE = _answer

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True).start()
    state.url = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        yield state
    finally:
        server.shutdown()
        server.server_close()
