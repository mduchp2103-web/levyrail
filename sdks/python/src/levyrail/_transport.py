"""One request to the API and what came back (docs/api-spec-v1.md sections 1.6 to 1.8), as
packages/sdk-ts/src/transport.ts. It sends a request once, never again: the retry loop is ``_send``.

What it keeps from going wrong (hard rule 5): the bearer key goes only to an https address (or http
to this computer), a redirect is refused and never followed (``http.client`` follows none), an id
that is not a UUID never reaches a path, and a request that changes state whose answer is lost or is
not the API's own is marked ``outcome_unknown``, never "failed": no answer; an answer that is not an
``application/problem+json`` (a proxy, a gateway) with a 5xx, a final 1xx, a 408 or a 499; a 2xx
that cannot be read; or a 5xx problem whose code does not say "nothing was written" (only
``cms_unavailable`` and ``kill_switch_busy`` do). A 4xx problem is a refusal. Nothing here puts
the key in an error.
"""

from __future__ import annotations

import contextlib
import http.client
import json
import math
import re
import socket
import ssl
import threading
import time
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any, Literal
from urllib.parse import quote, unquote, urlsplit

from levyrail._retry import Failure, HttpFailure, NetworkFailure, ProblemFailure, parse_retry_after
from levyrail._user_agent import user_agent
from levyrail.errors import FieldError, LevyrailError, LevyrailNetworkError

DEFAULT_BASE_URL = "https://api.levyrail.com"
_KEY = re.compile(r"[\x21-\x7e]+")
_IDEMPOTENCY_KEY = re.compile(r"[\x20-\x7e]{1,255}")
#: An answer larger than this is not read: an API answer is far smaller (spec 1.9: 512 KiB bodies).
MAX_ANSWER_BYTES = 1_048_576
#: A file is read up to the evidence pack's own limit (ADR-034 section 4.1: 25 MiB).
_MAX_FILE_BYTES = 25 * 1_048_576
_CHUNK = 65_536
_MAX_TIMEOUT_MS = 86_400_000
#: 5xx problem codes of the spec that say nothing was written (section 1.7, 1.8).
_NOTHING_WRITTEN = frozenset({"cms_unavailable", "kill_switch_busy"})
_PROBLEM_JSON = re.compile(r"application/problem\+json(?:\s*;|\Z)", re.IGNORECASE)
# An amount in atomic units of an asset: a decimal string, never a number (spec section 4.14).
_ATOMIC = re.compile(r"0|[1-9][0-9]{0,77}")
# A ``reason`` is a word of a closed list (spec section 4.1b), never prose: else it is dropped.
_REASON = re.compile(r"[a-z][a-z0-9_]{0,63}")
_LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
_PATH = re.compile(r"[A-Za-z0-9._~/{}%:@!$&'()*+,;=-]+")
_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE)
_BASE_URL_ERROR = "base_url must be an https address (or http to localhost)"


def check_base_url(value: str) -> str:
    """The bearer key goes to this address with every request: https, or http to this computer,
    with no user name, query or fragment. The message never repeats the address."""
    try:
        url = urlsplit(value)
        url.port  # noqa: B018 (a port that is not a number raises)
    except ValueError:
        raise ValueError(_BASE_URL_ERROR) from None
    host = url.hostname or ""
    try:
        host.encode("idna")  # an empty label, or one over 63 characters, is no name
    except UnicodeError:
        raise ValueError(_BASE_URL_ERROR) from None
    safe = url.scheme == "https" or (url.scheme == "http" and host in _LOCAL_HOSTS)
    if (
        not safe
        or not host
        or url.port == 0  # not "the default port"
        or "@" in url.netloc
        or "?" in value
        or "#" in value
        or "\\" in value  # WHATWG reads a backslash as a slash: another host
        or not value.isascii()
        or any(c <= " " or c == "\x7f" for c in value)
    ):
        raise ValueError(f"{_BASE_URL_ERROR} with no user name, query or fragment")
    return value.rstrip("/")


def check_id(value: str) -> str:
    """A path carries an id only if it is a UUID: ``..``, ``a/b`` and ``?x=1`` never leave it."""
    if not isinstance(value, str) or not _UUID.fullmatch(value):
        raise ValueError("an id is a UUID")
    return value


@dataclass(frozen=True)
class Call:
    method: Literal["GET", "POST", "PUT", "DELETE"]
    #: The path, with ``{id}`` where the id goes.
    path: str
    #: A member that is not a string or a finite number is left out.
    query: Mapping[str, object] | None = None
    #: The JSON body; ``None`` is no body.
    body: object = None
    #: The route takes an ``Idempotency-Key`` (spec 1.6): a create route.
    creates: bool = False
    #: Your own ``Idempotency-Key`` (1-255 printable ASCII characters); the SDK makes one otherwise.
    idempotency_key: str | None = None
    #: Replaces ``{id}`` in ``path``; it must be a UUID.
    id: str | None = None
    #: The answer is a file of this type (the evidence pack, spec 6.6i): its bytes, never parsed.
    file: Literal["application/zip"] | None = None


@dataclass(frozen=True)
class Prepared:
    """A checked call, built once and sent as it is by each attempt. It never holds the API key."""

    method: str
    url: str
    headers: Mapping[str, str]
    body: bytes | None
    #: The key of this call, the same on every attempt: that is what makes a resend safe.
    idempotency_key: str | None
    #: See ``Call.file``.
    file: str | None = None


@dataclass(frozen=True)
class Ok:
    value: Any


@dataclass(frozen=True)
class Failed:
    #: What ``decide_retry`` needs.
    failure: Failure
    #: This attempt may have changed state although it got no usable answer.
    unanswered: bool
    error: LevyrailError | LevyrailNetworkError = field(compare=False)


Attempt = Ok | Failed


def _query_value(v: object) -> str | None:
    if isinstance(v, str):
        return v
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    try:
        number = float(v)
    except OverflowError:  # an int no float holds: JavaScript has no such number
        return None
    return _js_number(number) if math.isfinite(number) else None


def _js_number(v: float) -> str:
    """``String(v)`` of JavaScript for a finite number: the shortest digits that read back, plain
    from 1e-6 up to (not including) 1e21, otherwise ``1e+21`` / ``1e-7``."""
    if v == 0:
        return "0"
    sign = "-" if v < 0 else ""
    _, digits, exponent = Decimal(repr(abs(v))).as_tuple()
    text = "".join(map(str, digits)).rstrip("0") or "0"
    n = len(digits) + int(exponent)  # the decimal point sits after n digits
    k = len(text)
    if k <= n <= 21:
        out = text + "0" * (n - k)
    elif 0 < n <= 21:
        out = text[:n] + "." + text[n:]
    elif -6 < n <= 0:
        out = "0." + "0" * -n + text
    else:
        e = n - 1
        out = text[0] + ("." + text[1:] if k > 1 else "") + ("e+" if e >= 0 else "e-") + str(abs(e))
    return sign + out


def _connect(conn: http.client.HTTPConnection, deadline: float) -> None:
    """``conn.connect()`` that never outlasts the attempt's deadline. The name lookup has no time
    limit of its own and each address gets a full one, so it runs in a thread that is abandoned at
    the deadline (it closes the connection itself if it ends later)."""
    done = threading.Event()
    abandoned = threading.Event()
    failure: list[BaseException] = []

    def run() -> None:
        try:
            conn.connect()
        except BaseException as e:
            failure.append(e)
        finally:
            done.set()
            if abandoned.is_set():
                conn.close()

    threading.Thread(target=run, daemon=True).start()
    if not done.wait(max(deadline - time.monotonic(), 0)):
        abandoned.set()
        if done.is_set():  # it ended in between: nobody else will close it
            conn.close()
        raise TimeoutError
    if failure:
        raise failure[0]


def _dumps(value: object) -> str:
    """JSON as JavaScript writes it. A ``Decimal`` (a number read from an answer) is written as its
    exact number text, never through a float; one that is not finite is refused."""
    nonce = uuid.uuid4().hex
    numbers: list[str] = []

    def exact(v: object) -> object:
        if isinstance(v, Decimal):
            if not v.is_finite():
                raise ValueError("a number that is not finite is not JSON")
            numbers.append(str(v))
            return f"{nonce}:{len(numbers) - 1}"
        if isinstance(v, dict):
            return {k: exact(x) for k, x in v.items()}
        if isinstance(v, (list, tuple)):
            return [exact(x) for x in v]
        return v

    text = json.dumps(exact(value), separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    for i, number in enumerate(numbers):
        text = text.replace(f'"{nonce}:{i}"', number, 1)
    return text


def _no_constant(name: str) -> object:
    raise ValueError(name)  # NaN and Infinity are not JSON


class _NoCredential:
    """The one value that means "send no credential" (a route the spec marks ``none``, the public
    receipt). Private: no caller can give it to ``Client``, so a client never goes out without its
    key."""

    def __repr__(self) -> str:
        return "<no credential>"


NO_CREDENTIAL = _NoCredential()


class Transport:
    def __init__(
        self,
        *,
        api_key: str | _NoCredential,
        base_url: str = DEFAULT_BASE_URL,
        timeout_ms: float = 30_000,
        now: Callable[[], float] | None = None,
        new_idempotency_key: Callable[[], str] | None = None,
    ) -> None:
        if api_key is not NO_CREDENTIAL and (
            not isinstance(api_key, str) or not _KEY.fullmatch(api_key)
        ):
            raise ValueError(
                "api_key must be a non-empty string of printable characters, no spaces"
            )
        self._base_url = check_base_url(base_url)
        if (
            isinstance(timeout_ms, bool)
            or not isinstance(timeout_ms, (int, float))
            or not 1 <= timeout_ms <= _MAX_TIMEOUT_MS
        ):
            raise ValueError("timeout_ms must be a number of milliseconds from 1 to one day")
        self._api_key = api_key
        self._tls = ssl.create_default_context()  # reads the CA store: once, not on every attempt
        self._timeout_s = timeout_ms / 1000
        self._now = now or (lambda: time.time() * 1000)
        self._new_key = new_idempotency_key or (lambda: str(uuid.uuid4()))

    def __repr__(self) -> str:  # never the key
        return "Transport(<api key hidden>)"

    def prepare(self, call: Call) -> Prepared:
        """Checks a call and builds the request, once: nothing is sent if anything is wrong."""
        # A path starts with one /: `@host/x` after the base address would name another host.
        if not call.path.startswith("/") or call.path.startswith("//"):
            raise ValueError("a path starts with a single /")
        if not _PATH.fullmatch(call.path):
            raise ValueError("a path has only the characters of a URL path")
        path = call.path if call.id is None else call.path.replace("{id}", check_id(call.id), 1)
        if any(unquote(part) in (".", "..") for part in path.split("/")):
            raise ValueError("a path has no . or .. segment")
        key = None
        if call.creates:
            key = self._new_key() if call.idempotency_key is None else call.idempotency_key
        if key is not None and not (isinstance(key, str) and _IDEMPOTENCY_KEY.fullmatch(key)):
            raise ValueError("idempotency_key must be 1 to 255 printable ASCII characters")
        # ADR-020 2.1: a key that starts with "user:" is a person's; the API refuses an agent's.
        if key is not None and key.startswith("user:"):
            raise ValueError("idempotency_key must not start with user: (a person's keys only)")
        pairs = [(k, _query_value(v)) for k, v in (call.query or {}).items()]
        safe = "-_.!~*'()"  # what encodeURIComponent leaves
        query = "&".join(f"{quote(k, safe)}={quote(v, safe)}" for k, v in pairs if v is not None)
        accept = f"{call.file}, application/problem+json" if call.file else "application/json"
        headers = {"Accept": accept, "User-Agent": user_agent()}
        if call.body is not None:
            headers["Content-Type"] = "application/json"
        if key is not None:  # an RFC 9651 string: a quote and a backslash are escaped
            headers["Idempotency-Key"] = '"' + re.sub(r'([\\"])', r"\\\1", key) + '"'
        body = None
        if call.body is not None:
            try:
                body = _dumps(call.body).encode()
            except RecursionError:  # nothing was sent: a bad value, not an unknown outcome
                raise ValueError("the body is nested too deeply") from None
        url = f"{self._base_url}{path}{'?' + query if query else ''}"
        return Prepared(call.method, url, headers, body, key, call.file)

    def _exchange(
        self, req: Prepared, deadline: float
    ) -> tuple[int, http.client.HTTPResponse, bytes | None]:
        """Sends the request; returns the status, the headers and the body (``None`` past the
        limit)."""
        url = urlsplit(req.url)
        # The port is always given: with none, ``http.client`` reads the end of ``::1`` as one.
        host = url.hostname or ""
        conn: http.client.HTTPConnection = (
            http.client.HTTPSConnection(
                host, url.port or 443, timeout=self._timeout_s, context=self._tls
            )
            if url.scheme == "https"
            else http.client.HTTPConnection(host, url.port or 80, timeout=self._timeout_s)
        )
        # The time limit is for the whole attempt, as the TypeScript SDK's abort: a watchdog shuts
        # the socket down at the deadline, whatever phase the answer is in (a server that drips
        # its head or its body a line at a time never holds an attempt longer).
        expired = threading.Event()
        watchdog: threading.Timer | None = None
        try:
            _connect(conn, deadline)  # the name lookup, the connect and the handshake
            sock = conn.sock
            left = deadline - time.monotonic()
            if sock is None or left <= 0:
                raise TimeoutError

            def expire() -> None:
                expired.set()
                with contextlib.suppress(OSError):  # the plain socket's, under any TLS layer
                    socket.socket.shutdown(sock, socket.SHUT_RDWR)

            watchdog = threading.Timer(left, expire)
            watchdog.daemon = True
            watchdog.start()
            answer = self._talk(conn, req, url.path + (f"?{url.query}" if url.query else ""))
            if expired.is_set():  # what was read before the shutdown is not the whole answer
                raise TimeoutError
            return answer
        except (OSError, http.client.HTTPException):
            if expired.is_set():
                raise TimeoutError from None
            raise
        finally:
            if watchdog is not None:
                watchdog.cancel()
            conn.close()

    def _talk(
        self, conn: http.client.HTTPConnection, req: Prepared, target: str
    ) -> tuple[int, http.client.HTTPResponse, bytes | None]:
        # (http.client sends no cookie of its own: without a key nothing names anyone)
        headers = dict(req.headers)
        if isinstance(self._api_key, str):
            headers["Authorization"] = f"Bearer {self._api_key}"
        conn.request(req.method, target, body=req.body, headers=headers)
        res = conn.getresponse()
        if 300 <= res.status < 400:
            return res.status, res, b""  # never read, never followed
        # Several Content-Length values that differ are no framing (RFC 9110 section 8.6, RFC 9112
        # section 6.3): ``http.client`` would read the first one and hand a cut or too long body as
        # the answer.
        lengths = {
            v.strip() for h in res.headers.get_all("Content-Length", []) for v in h.split(",")
        }
        if len(lengths) > 1:
            raise http.client.HTTPException("conflicting Content-Length values")
        # ``http.client``'s own reading of the length (`None`: none): what ends the body, and so
        # what says it was cut. A repeated header is read as it does, never as no length.
        declared = res.length or 0
        is_file = req.file is not None and 200 <= res.status < 300
        limit = _MAX_FILE_BYTES if is_file else MAX_ANSWER_BYTES
        if declared > limit:
            return res.status, res, None
        # A file needs a length or chunks: where only the close ends it, a part looks whole.
        if is_file and res.length is None and not res.chunked:
            raise http.client.IncompleteRead(b"")
        # Read in pieces, never past the limit: a gateway may stream without end.
        data = bytearray()
        while True:
            chunk = res.read1(_CHUNK)
            if not chunk:
                if len(data) < declared:  # the connection closed early: not the whole answer
                    raise http.client.IncompleteRead(bytes(data), declared - len(data))
                return res.status, res, bytes(data)
            data += chunk
            if len(data) > limit:
                return res.status, res, None

    def attempt(
        self, req: Prepared, attempts: int = 1, earlier_unanswered: bool = False
    ) -> Attempt:
        """One attempt: sent once, never again."""
        changes_state = req.method != "GET"
        keyed = req.idempotency_key
        deadline = time.monotonic() + self._timeout_s
        try:
            status, res, raw = self._exchange(req, deadline)
        except (OSError, http.client.HTTPException) as e:
            # Any request that changes state may have been done, key or not (hard rule 5).
            timed_out = isinstance(e, TimeoutError) or time.monotonic() >= deadline
            lost = LevyrailNetworkError(
                timed_out=timed_out,
                outcome_unknown=changes_state,
                attempts=attempts,
                idempotency_key=keyed,
            )
            return Failed(NetworkFailure(), changes_state, lost)

        def known(unknown_now: bool) -> dict[str, Any]:
            # Once an attempt of a call that changes state got no answer, the call may have been
            # done, whatever the later attempts were answered (spec 1.8).
            return {
                "attempts": attempts,
                "outcome_unknown": earlier_unanswered or unknown_now,
                "idempotency_key": keyed,
            }

        if 300 <= status < 400:
            error = LevyrailError(
                status=status, code="unexpected_redirect", retryable=False, **known(False)
            )
            return Failed(HttpFailure(status), False, error)
        ok = 200 <= status < 300
        # An answer that is not the API's own problem document and that a gateway gives after the
        # request may have been handled (a final 1xx, 408, 499) does not prove that nothing was
        # done (R6PY-4); a bare 5xx never did (hard rule 5). Any other bare 4xx stays a refusal.
        unproven = changes_state and (status >= 500 or status < 200 or status in (408, 499))
        # An answer that cannot be read leaves nothing to rely on for a request that changes state.
        unreadable = changes_state and (ok or unproven)

        def invalid() -> Failed:
            error = LevyrailError(
                status=status, code="invalid_response", retryable=False, **known(unreadable)
            )
            return Failed(HttpFailure(status), unreadable, error)

        if raw is None:  # over the limit
            return invalid()
        if req.file is not None and ok:
            # A whole file of the type asked for, or an error: never a proxy's page, never a part,
            # never compressed bytes (``http.client`` asks for none and decodes none).
            kind = (res.getheader("Content-Type") or "").split(";")[0].strip().lower()
            encoding = (res.getheader("Content-Encoding") or "identity").strip().lower()
            whole = status == 200 and kind == req.file and encoding == "identity" and raw != b""
            return Ok(raw) if whole else invalid()
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError:
            # Bytes that are not UTF-8 are not an answer to read as JSON: replacing them would put
            # characters the server never sent into a value (R6PY-8). A non-2xx still takes the
            # bare-answer path below (a gateway's page).
            if ok:
                return invalid()
            text = raw.decode("utf-8-sig", errors="replace")
        try:
            value = (
                None
                if text == ""
                else json.loads(text, parse_float=Decimal, parse_constant=_no_constant)
            )
            parsed = True
        except (ValueError, RecursionError):  # not JSON, or nested past what Python reads
            value, parsed = None, False
        # A 2xx is the answer, whatever it says (a 202, an UNKNOWN outcome): a value, never an error
        # to retry. One that is not JSON is not an answer to rely on; an empty one is only a 204.
        if ok:
            if not parsed or (text == "" and status != 204):
                return invalid()
            # Every JSON route of the API answers an object (checked against apps/api/openapi.json:
            # no 2xx answer is an array); a list, or a bare null, number or string on a 200, is not
            # an answer the SDK can hand to a caller (R6PY-5, R7-C16-1).
            if text != "" and not isinstance(value, dict):
                return invalid()
            return Ok(value)

        asked = parse_retry_after(res.getheader("Retry-After"), self._now())
        seconds = asked.seconds if asked is not None else None
        after_unreadable = asked is not None and asked.unreadable
        # Only a problem document is the API's own word (a proxy may answer JSON with a code too).
        if (
            _PROBLEM_JSON.match(res.getheader("Content-Type") or "")
            and isinstance(value, dict)
            and isinstance(value.get("code"), str)
        ):
            code: str = value["code"]
            retryable = value.get("retryable") is True
            # A 5xx of the API is a refusal only where the spec says nothing was written.
            maybe_done = changes_state and status >= 500 and code not in _NOTHING_WRITTEN
            raw_errors = value.get("errors")
            errors = (
                tuple(
                    FieldError(e["path"], e["message"])
                    for e in raw_errors
                    if isinstance(e, dict)
                    and isinstance(e.get("path"), str)
                    and isinstance(e.get("message"), str)
                )
                if isinstance(raw_errors, list)
                else None
            )

            def text_of(name: str) -> str | None:
                v = value.get(name)
                return v if isinstance(v, str) else None

            held = text_of("held")
            reason = text_of("reason")
            error = LevyrailError(
                status=status,
                code=code,
                retryable=retryable,
                title=text_of("title"),
                detail=text_of("detail"),
                remediation=text_of("remediation"),
                errors=errors,
                scope=text_of("scope"),
                limit=text_of("limit"),
                held=held if held is not None and _ATOMIC.fullmatch(held) else None,
                reason=reason if reason is not None and _REASON.fullmatch(reason) else None,
                retry_after_seconds=seconds,
                **known(maybe_done),
            )
            return Failed(ProblemFailure(retryable, seconds, after_unreadable), maybe_done, error)
        error = LevyrailError(
            status=status,
            code="unknown",
            retryable=False,
            retry_after_seconds=seconds,
            **known(unproven),
        )
        return Failed(HttpFailure(status, seconds, after_unreadable), unproven, error)

    def send(self, call: Call) -> Any:
        """Checks the call, sends it once, returns the value or raises the error."""
        result = self.attempt(self.prepare(call))
        if isinstance(result, Ok):
            return result.value
        raise result.error
