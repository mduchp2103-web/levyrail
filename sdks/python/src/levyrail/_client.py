"""The client: typed calls of the public v1 API (docs/api-spec-v1.md), with the retry rule of
section 1.8. Answers are the API's JSON as dictionaries; a problem is a ``LevyrailError``."""

from __future__ import annotations

import json
import math
import re
import uuid
from collections.abc import Callable, Iterator, Mapping
from time import sleep as _sleep
from time import time as _time
from typing import Any
from urllib.parse import quote, urlsplit

from ._retry import (
    Failure,
    HttpFailure,
    NetworkFailure,
    ProblemFailure,
    decide_retry,
    parse_retry_after,
)
from ._transport import MAX_ANSWER_BYTES, HttpRequest, Transport, TransportError, urllib_transport
from .errors import FieldError, LevyrailError, LevyrailNetworkError

JSON = dict[str, Any]

DEFAULT_BASE_URL = "https://api.levyrail.com"
_KEY_PATTERN = re.compile(r"[\x21-\x7E]+")
_IDEMPOTENCY_KEY_PATTERN = re.compile(r"[\x20-\x7E]{1,255}")
_MAX_TIMER_MS = 86_400_000
_LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
_UUID = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")


def _is_number(value: object) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool) and math.isfinite(value)


def _check_base_url(value: str) -> str:
    """The bearer key goes to this address with every request: https, or http to this computer (a
    mock or a local test). No user name, query or fragment: they would be sent or lost. The message
    never repeats the address, which may hold a secret."""
    try:
        url = urlsplit(value)
        host = url.hostname
        user = url.username  # None when there is no user info; the password needs one
    except ValueError:
        raise TypeError("base_url must be an https address (or http to localhost)") from None
    safe = url.scheme == "https" or (url.scheme == "http" and host in _LOCAL_HOSTS)
    if not safe or not host or user is not None or url.query or url.fragment:
        raise TypeError(
            "base_url must be an https address (or http to localhost) with no user name, "
            "query or fragment"
        )
    return value.rstrip("/")


def _declared_length(headers: Mapping[str, str]) -> int:
    try:
        return int(headers.get("content-length", "0"))
    except ValueError:
        return 0


def _text(problem: Mapping[str, Any], name: str) -> str | None:
    value = problem.get(name)
    return value if isinstance(value, str) else None


def _field_errors(value: object) -> tuple[FieldError, ...] | None:
    if not isinstance(value, list):
        return None
    return tuple(
        FieldError(item["path"], item["message"])
        for item in value
        if isinstance(item, dict)
        and isinstance(item.get("path"), str)
        and isinstance(item.get("message"), str)
    )


class Client:
    """A client for one API key. The key decides the tenant: no call takes an organisation, a
    client or an agent (CLAUDE.md rule 2)."""

    def __init__(
        self,
        api_key: str,
        *,
        base_url: str = DEFAULT_BASE_URL,
        max_retries: int = 2,
        max_wait_ms: int = 10_000,
        timeout_ms: int = 30_000,
        transport: Transport | None = None,
        sleep: Callable[[float], None] | None = None,
        new_idempotency_key: Callable[[], str] | None = None,
        now: Callable[[], float] | None = None,
    ) -> None:
        if not _KEY_PATTERN.fullmatch(api_key):
            raise TypeError("api_key must be a non-empty string of printable characters, no spaces")
        # A number that is not one would make the SDK resend without end, or not wait at all.
        if (
            isinstance(max_retries, bool)
            or not isinstance(max_retries, int)
            or not 0 <= max_retries <= 10
        ):
            raise TypeError("max_retries must be a whole number from 0 to 10")
        if not _is_number(max_wait_ms) or not 0 <= max_wait_ms <= _MAX_TIMER_MS:
            raise TypeError("max_wait_ms must be a number of milliseconds from 0 to one day")
        if not _is_number(timeout_ms) or not 1 <= timeout_ms <= _MAX_TIMER_MS:
            raise TypeError("timeout_ms must be a number of milliseconds from 1 to one day")
        self._api_key = api_key
        self._base_url = _check_base_url(base_url)
        self._max_retries = max_retries
        self._max_wait_ms = max_wait_ms
        self._timeout_s = timeout_ms / 1000
        self._transport: Transport = transport or urllib_transport
        self._sleep: Callable[[float], None] = sleep or _sleep
        self._new_key: Callable[[], str] = new_idempotency_key or (lambda: str(uuid.uuid4()))
        #: The clock, in seconds since the epoch, that a ``Retry-After`` date is read against.
        self._now: Callable[[], float] = now or _time
        self.actions = Actions(self)
        self.budget = Budget(self)
        self.policy = Policy(self)
        self.kill_switch = KillSwitch(self)
        self.usage = Usage(self)

    def __repr__(self) -> str:
        # never the key
        return f"Client(base_url={self._base_url!r})"

    def _send(
        self,
        method: str,
        path: str,
        *,
        query: Mapping[str, object] | None = None,
        body: Mapping[str, Any] | None = None,
        creates: bool = False,
        idempotency_key: str | None = None,
    ) -> Any:
        key = (self._new_key() if idempotency_key is None else idempotency_key) if creates else None
        if key is not None and not _IDEMPOTENCY_KEY_PATTERN.fullmatch(key):
            raise TypeError("idempotency_key must be 1 to 255 printable ASCII characters")
        pairs = [
            f"{quote(name, safe='')}={quote(str(value), safe='')}"
            for name, value in (query or {}).items()
            if isinstance(value, str | int) and not isinstance(value, bool)
        ]
        url = f"{self._base_url}{path}" + (f"?{'&'.join(pairs)}" if pairs else "")
        headers = {"Authorization": f"Bearer {self._api_key}", "Accept": "application/json"}
        data: bytes | None = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode()
        # The same key on every attempt of this call: that is what makes a resend safe.
        if key is not None:
            # an RFC 9651 string: a quote and a backslash inside are escaped with a backslash
            escaped = key.replace("\\", "\\\\").replace('"', '\\"')
            headers["Idempotency-Key"] = f'"{escaped}"'
        request = HttpRequest(method, url, headers, data, self._timeout_s)

        # Once any attempt of a call that changes state got no answer (or only a gateway's 5xx),
        # the call may have been done, whatever the later attempts were answered (spec 1.8).
        unanswered = False
        attempts = 0
        while True:
            attempts += 1
            retries_done = attempts - 1
            #: What an error says of the call, so a caller can settle it (spec section 1.8).
            known: dict[str, Any] = {"attempts": attempts, "idempotency_key": key}

            def again(failure: Failure, done: int = retries_done) -> bool:
                decision = decide_retry(
                    method=method,
                    has_idempotency_key=key is not None,
                    retries_done=done,
                    max_retries=self._max_retries,
                    max_wait_ms=self._max_wait_ms,
                    failure=failure,
                )
                if not decision.retry or decision.wait_ms is None:
                    return False
                self._sleep(decision.wait_ms / 1000)
                return True

            try:
                response = self._transport(request)
            except TransportError as error:
                unanswered = unanswered or method != "GET"
                if again(NetworkFailure()):
                    continue
                raise LevyrailNetworkError(
                    timed_out=error.timed_out,
                    # Any request that changes state may have been done, key or not (hard rule 5).
                    outcome_unknown=method != "GET",
                    attempts=attempts,
                    idempotency_key=key,
                ) from None

            # The API never redirects: a redirect would send this request, and the key, where the
            # caller did not name.
            if 300 <= response.status < 400:
                raise LevyrailError(
                    status=response.status,
                    code="unexpected_redirect",
                    retryable=False,
                    outcome_unknown=unanswered,
                    **known,
                )
            # A gateway's answer that is not the API's: for a request that changes state, it may
            # be done.
            unknown_if_done = method != "GET" and response.status >= 500
            # An answer that cannot be read (too big, or a success that is not JSON) leaves nothing
            # to rely on for a request that changes state: replay it with its key, or read.
            unreadable_leaves_unknown = method != "GET" and (
                200 <= response.status < 300 or unknown_if_done
            )
            if (
                len(response.body) > MAX_ANSWER_BYTES
                or _declared_length(response.headers) > MAX_ANSWER_BYTES
            ):
                raise LevyrailError(
                    status=response.status,
                    code="invalid_response",
                    retryable=False,
                    outcome_unknown=unanswered or unreadable_leaves_unknown,
                    **known,
                )
            text = response.body.decode("utf-8", errors="replace")
            parsed: object = None
            well_formed = True
            if text != "":
                try:
                    parsed = json.loads(text)
                except (ValueError, RecursionError):  # not JSON, or nested past what Python reads
                    well_formed = False
            if 200 <= response.status < 300:
                if not well_formed:
                    raise LevyrailError(
                        status=response.status,
                        code="invalid_response",
                        retryable=False,
                        outcome_unknown=unreadable_leaves_unknown,
                        **known,
                    )
                return parsed

            asked = parse_retry_after(response.headers.get("retry-after"), self._now() * 1000)
            retry_after = asked.seconds if asked is not None else None
            unreadable = asked is not None and asked.unreadable
            if isinstance(parsed, dict) and isinstance(parsed.get("code"), str):
                retryable = parsed.get("retryable") is True
                if again(ProblemFailure(retryable, retry_after, unreadable)):
                    continue
                raise LevyrailError(
                    status=response.status,
                    code=parsed["code"],
                    retryable=retryable,
                    outcome_unknown=unanswered,
                    **known,
                    title=_text(parsed, "title"),
                    detail=_text(parsed, "detail"),
                    remediation=_text(parsed, "remediation"),
                    errors=_field_errors(parsed.get("errors")),
                    retry_after_seconds=retry_after,
                )
            unanswered = unanswered or unknown_if_done
            if again(HttpFailure(response.status, retry_after, unreadable)):
                continue
            raise LevyrailError(
                status=response.status,
                code="unknown",
                retryable=False,
                outcome_unknown=unanswered,
                **known,
                retry_after_seconds=retry_after,
            )


def _id(value: str) -> str:
    """An id goes into a path only if it is a UUID: ``..``, ``a/b`` and ``?x=1`` never leave it."""
    if not _UUID.fullmatch(value):
        raise TypeError("an id is a UUID")
    return value


class Actions:
    def __init__(self, client: Client) -> None:
        self._c = client

    def propose(self, body: Mapping[str, Any], *, idempotency_key: str | None = None) -> JSON:
        """Propose an action (delegated, generic; spec section 4.1). The SDK makes the
        ``Idempotency-Key`` unless you pass one."""
        result: JSON = self._c._send(
            "POST", "/v1/actions", body=body, creates=True, idempotency_key=idempotency_key
        )
        return result

    def get(self, action_id: str) -> JSON:
        result: JSON = self._c._send("GET", f"/v1/actions/{_id(action_id)}")
        return result

    def list(
        self,
        *,
        authorization_status: str | None = None,
        execution_status: str | None = None,
        verification_status: str | None = None,
        type: str | None = None,
        execution_mode: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> JSON:
        """One page of actions: ``{"data": [...], "next_cursor": str | None}``."""
        query = {
            "authorization_status": authorization_status,
            "execution_status": execution_status,
            "verification_status": verification_status,
            "type": type,
            "execution_mode": execution_mode,
            "limit": limit,
            "cursor": cursor,
        }
        result: JSON = self._c._send("GET", "/v1/actions", query=query)
        return result

    def list_all(
        self,
        *,
        authorization_status: str | None = None,
        execution_status: str | None = None,
        verification_status: str | None = None,
        type: str | None = None,
        execution_mode: str | None = None,
        limit: int | None = None,
    ) -> Iterator[JSON]:
        """Every action, page after page (``next_cursor`` is followed to the end)."""
        cursor: str | None = None
        followed: set[str] = set()
        while True:
            page = self.list(
                authorization_status=authorization_status,
                execution_status=execution_status,
                verification_status=verification_status,
                type=type,
                execution_mode=execution_mode,
                limit=limit,
                cursor=cursor,
            )
            yield from page["data"]
            cursor = page.get("next_cursor")
            if cursor is None:
                return
            # An empty cursor, or one already followed, would loop for ever: the server is wrong.
            if cursor == "" or cursor in followed:
                raise LevyrailError(
                    status=200, code="invalid_response", retryable=False, attempts=1
                )
            followed.add(cursor)

    def receipt(self, action_id: str) -> JSON:
        result: JSON = self._c._send("GET", f"/v1/actions/{_id(action_id)}/receipt")
        return result

    def cancel(self, action_id: str, body: Mapping[str, Any] | None = None) -> JSON:
        """No ``Idempotency-Key`` (cancel is idempotent by its action): so no automatic resend."""
        result: JSON = self._c._send("POST", f"/v1/actions/{_id(action_id)}/cancel", body=body)
        return result

    def decide(self, action_id: str, body: Mapping[str, Any]) -> JSON:
        """A human key. Approve or reject the snapshot hash the approver was shown."""
        result: JSON = self._c._send("POST", f"/v1/approvals/{_id(action_id)}/decision", body=body)
        return result

    def issue_execution_token(
        self,
        action_id: str,
        body: Mapping[str, Any] | None = None,
        *,
        idempotency_key: str | None = None,
    ) -> JSON:
        """Permission to execute: one token per action, ever (spec section 4.2)."""
        result: JSON = self._c._send(
            "POST",
            f"/v1/actions/{_id(action_id)}/execution-token",
            body=body,
            creates=True,
            idempotency_key=idempotency_key,
        )
        return result

    def report_result(
        self, action_id: str, body: Mapping[str, Any], *, idempotency_key: str | None = None
    ) -> JSON:
        """What happened, by the execution token (spec section 4.3). A timeout is settled by
        reading, not by repeating the work."""
        result: JSON = self._c._send(
            "POST",
            f"/v1/actions/{_id(action_id)}/result",
            body=body,
            creates=True,
            idempotency_key=idempotency_key,
        )
        return result

    def resolve_unknown(self, action_id: str, body: Mapping[str, Any]) -> JSON:
        """A human key settles an ``UNKNOWN`` outcome (spec section 4.7)."""
        result: JSON = self._c._send("POST", f"/v1/actions/{_id(action_id)}/resolution", body=body)
        return result


class Budget:
    def __init__(self, client: Client) -> None:
        self._c = client

    def get(self, *, currency: str | None = None) -> JSON:
        result: JSON = self._c._send("GET", "/v1/budget", query={"currency": currency})
        return result


class Policy:
    def __init__(self, client: Client) -> None:
        self._c = client

    def get(self) -> JSON:
        result: JSON = self._c._send("GET", "/v1/policy")
        return result

    def publish(self, body: Mapping[str, Any]) -> JSON:
        """A human key with ``policies:write``."""
        result: JSON = self._c._send("POST", "/v1/policy/versions", body=body)
        return result


class KillSwitch:
    def __init__(self, client: Client) -> None:
        self._c = client

    def get(self) -> JSON:
        result: JSON = self._c._send("GET", "/v1/kill-switch")
        return result

    def set(self, body: Mapping[str, Any]) -> JSON:
        """A human key with ``kill_switch:write``."""
        result: JSON = self._c._send("POST", "/v1/kill-switch", body=body)
        return result


class Usage:
    def __init__(self, client: Client) -> None:
        self._c = client

    def get(self) -> JSON:
        result: JSON = self._c._send("GET", "/v1/usage")
        return result
