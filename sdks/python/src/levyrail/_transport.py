"""The one place the SDK touches the network: a callable from a request to a response.

The default is the standard library's ``urllib`` (no dependency). A caller may pass its own (to
use ``httpx``, to add a proxy, or in a test). It must not follow a redirect: the API never
redirects, and a redirect would carry the key to another host.
"""

from __future__ import annotations

import http.client
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from http.client import HTTPMessage
from typing import IO


@dataclass(frozen=True)
class HttpRequest:
    method: str
    url: str
    headers: Mapping[str, str]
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


def _lower(headers: Mapping[str, str]) -> dict[str, str]:
    return {name.lower(): value for name, value in headers.items()}


def urllib_transport(request: HttpRequest) -> HttpResponse:
    """Send a request with ``urllib``; an error status is an answer, not an exception."""
    if not request.url.startswith(("http://", "https://")):
        raise ValueError("the URL must be http or https")
    prepared = urllib.request.Request(  # noqa: S310 - the scheme is checked above
        request.url, data=request.body, method=request.method, headers=dict(request.headers)
    )
    try:
        with _OPENER.open(prepared, timeout=request.timeout_s) as response:
            return HttpResponse(response.status, _lower(dict(response.headers)), response.read())
    except urllib.error.HTTPError as error:
        with error:
            return HttpResponse(error.code, _lower(dict(error.headers)), error.read())
    except urllib.error.URLError as error:
        raise TransportError(timed_out=isinstance(error.reason, TimeoutError)) from None
    except TimeoutError:
        raise TransportError(timed_out=True) from None
    except (OSError, http.client.HTTPException):
        raise TransportError(timed_out=False) from None
