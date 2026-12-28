"""The default transport of the on-chain anchor check ends within a bounded time even when the
source drips the *head* of its answer one byte at a time (R6PY-6, Fable audit round 6): each
wait is short, so a per-wait timeout never fires, and the body deadline starts only after the
head. The whole call is cut off at about twice the timeout (hard rule 5: it is a read, but it must
end)."""

from __future__ import annotations

import http.server
import threading
import time
from typing import Any

import pytest

from levyrail._anchor_onchain import _SourceError, _urllib_post


class _DripsItsHead(http.server.BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        self.rfile.read(int(self.headers["Content-Length"]))
        try:
            for byte in b"HTTP/1.1 200 OK" * 4:
                self.wfile.write(bytes([byte]))
                self.wfile.flush()
                time.sleep(0.1)
        except OSError:
            pass

    def log_message(self, *_: Any) -> None:
        pass


def test_a_source_that_drips_the_head_of_its_answer_is_cut_off() -> None:
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _DripsItsHead)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}/rpc"
    try:
        started = time.monotonic()
        with pytest.raises(_SourceError):
            _urllib_post(url, b"{}", 0.3)
        assert time.monotonic() - started < 1.5  # twice the timeout and a margin; unbounded before
    finally:
        server.shutdown()
        server.server_close()
