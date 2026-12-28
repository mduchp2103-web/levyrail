"""The default transport of the on-chain anchor check ends within a bounded time even when the
source drips the *head* of its answer one byte at a time (R6PY-6, Fable audit round 6): each
wait is short, so a per-wait timeout never fires, and the body deadline starts only after the
head. The whole call is cut off at about twice the timeout (hard rule 5: it is a read, but it must
end)."""

from __future__ import annotations

import contextlib
import gc
import http.server
import os
import threading
import time
import urllib.error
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


def test_the_check_ends_as_a_source_error_when_the_head_is_dripped() -> None:
    from test_anchor_onchain import base, on_base

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _DripsItsHead)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}/rpc"
    try:
        started = time.monotonic()
        assert on_base(base(), rpc_url=url, post=None, timeout=0.3) == "source_error"
        assert time.monotonic() - started < 1.5
    finally:
        server.shutdown()
        server.server_close()


def _open_sockets() -> int:
    import os

    count = 0
    for fd in os.listdir("/proc/self/fd"):
        with contextlib.suppress(OSError):
            count += os.readlink(f"/proc/self/fd/{fd}").startswith("socket:")
    return count


@pytest.mark.skipif(not os.path.isdir("/proc/self/fd"), reason="counts open sockets through /proc")
def test_a_refused_call_leaves_no_socket_open_after_it() -> None:
    # Raising the helper's exception from a list that its traceback points back to kept the answer,
    # and so its socket, open until the garbage collector ran (found by the review of this change).
    class Refuses(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(500)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, *_: Any) -> None:
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Refuses)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}/rpc"
    gc.collect()
    gc.disable()
    try:
        before = _open_sockets()
        for _ in range(20):
            with pytest.raises(urllib.error.HTTPError):
                _urllib_post(url, b"{}", 2)
        # the server's own sockets are in this process too: allow the ones it still holds
        time.sleep(0.2)
        after = _open_sockets()
    finally:
        gc.enable()
        server.shutdown()
        server.server_close()
    assert after - before <= 2
