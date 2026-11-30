"""The one place the SDK touches the network: a callable from a request to a response.

The default is the standard library's ``urllib`` (no dependency). A caller may pass its own (to
use ``httpx``, to add a proxy, or in a test). It must not follow a redirect: the API never
redirects, and a redirect would carry the key to another host.
"""

from __future__ import annotations

import http.client
import re
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from http.client import HTTPMessage
from typing import IO, Any


@dataclass(frozen=True)
class HttpRequest:
    method: str
    url: str
    #: Not in the repr: it holds the bearer key.
    headers: Mapping[str, str] = field(repr=False)
    body: bytes | None
    timeout_s: float


@dataclass(frozen=True)
class HttpResponse:
    status: int
    #: Header names in lower case.
    headers: Mapping[str, str]
    body: bytes


class TransportError(Exception):
    """No answer arrived. ``timed_out`` says whether the request ran out of time."""

    def __init__(self, *, timed_out: bool) -> None:
        super().__init__("timed out" if timed_out else "connection failed")
        self.timed_out = timed_out


Transport = Callable[[HttpRequest], HttpResponse]

#: An answer larger than this is not read: an API answer is far smaller (spec section 1.9: 512 KiB
#: bodies). The default transport reads one byte more, so the client can see it was too big.
MAX_ANSWER_BYTES = 1_048_576


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse every redirect: the answer is then the 3xx itself, which the client reports."""

    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: IO[bytes],
        code: int,
        msg: str,
        headers: HTTPMessage,
        newurl: str,
    ) -> None:
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def _read_bounded(response: Any, deadline: float) -> bytes:
    """The body, at most one byte more than the limit, and read before ``deadline`` (``urllib``'s
    timeout is for each wait on the socket, so a body that drips would never end). A body shorter
    than its Content-Length (the connection dropped) is an error, as a read of the whole body would
    have made it."""
    chunks: list[bytes] = []
    size = 0
    while size <= MAX_ANSWER_BYTES:
        if time.monotonic() > deadline:
            raise TimeoutError
        chunk: bytes = response.read1(min(65536, MAX_ANSWER_BYTES + 1 - size))
        if not chunk:
            break
        chunks.append(chunk)
        size += len(chunk)
    data = b"".join(chunks)
    declared = response.headers.get("Content-Length")
    # (only when the body ended: one cut off at the limit is too big, not truncated)
    ended = size <= MAX_ANSWER_BYTES
    if ended and declared is not None and _DIGITS.fullmatch(declared) and len(data) < int(declared):
        raise http.client.IncompleteRead(data, int(declared) - len(data))
    return data


_DIGITS = re.compile(r"[0-9]+")


def _lower(headers: Mapping[str, str]) -> dict[str, str]:
    return {name.lower(): value for name, value in headers.items()}


def urllib_transport(request: HttpRequest) -> HttpResponse:
    """Send a request with ``urllib``; an error status is an answer, not an exception."""
    if not request.url.startswith(("http://", "https://")):
        raise ValueError("the URL must be http or https")
    prepared = urllib.request.Request(  # noqa: S310 - the scheme is checked above
        request.url, data=request.body, method=request.method, headers=dict(request.headers)
    )
    deadline = time.monotonic() + request.timeout_s
    try:
        try:
            with _OPENER.open(prepared, timeout=request.timeout_s) as response:
                return HttpResponse(
                    response.status,
                    _lower(dict(response.headers)),
                    _read_bounded(response, deadline),
                )
        except urllib.error.HTTPError as error:
            # An error status is an answer; but reading its body can fail like any read, and that
            # is a failure of the transport, not an escape of ``urllib`` (handled below).
            with error:
                return HttpResponse(
                    error.code, _lower(dict(error.headers)), _read_bounded(error, deadline)
                )
    except urllib.error.URLError as error:
        raise TransportError(timed_out=isinstance(error.reason, TimeoutError)) from None
    except TimeoutError:
        raise TransportError(timed_out=True) from None
    except (OSError, http.client.HTTPException):
        raise TransportError(timed_out=False) from None
