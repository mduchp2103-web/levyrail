"""The client: typed calls of the public v1 API (docs/api-spec-v1.md), with the retry rule of
section 1.8. Answers are the API's JSON as dictionaries; a problem is a ``LevyrailError``."""

from __future__ import annotations

import json
import re
import uuid
from collections.abc import Callable, Iterator, Mapping
from time import sleep as _sleep
from typing import Any
from urllib.parse import quote

from ._retry import Failure, HttpFailure, NetworkFailure, ProblemFailure, decide_retry
from ._transport import HttpRequest, Transport, TransportError, urllib_transport
from .errors import FieldError, LevyrailError, LevyrailNetworkError

JSON = dict[str, Any]

DEFAULT_BASE_URL = "https://api.levyrail.com"
_KEY_PATTERN = re.compile(r"[\x21-\x7E]+")
_IDEMPOTENCY_KEY_PATTERN = re.compile(r"[\x20-\x7E]{1,255}")
_SECONDS = re.compile(r"[0-9]{1,9}")


def _seconds(header: str | None) -> int | None:
    if header is None:
        return None
    value = header.strip()
    return int(value) if _SECONDS.fullmatch(value) else None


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
    ) -> None:
        if not _KEY_PATTERN.fullmatch(api_key):
            raise TypeError("api_key must be a non-empty string of printable characters, no spaces")
        self._api_key = api_key
        self._base_url = base_url.rstrip("/")
        self._max_retries = max_retries
        self._max_wait_ms = max_wait_ms
        self._timeout_s = timeout_ms / 1000
        self._transport: Transport = transport or urllib_transport
        self._sleep: Callable[[float], None] = sleep or _sleep
        self._new_key: Callable[[], str] = new_idempotency_key or (lambda: str(uuid.uuid4()))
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
        key = (idempotency_key or self._new_key()) if creates else None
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

        attempts = 0
        while True:
            attempts += 1
            retries_done = attempts - 1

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
                if again(NetworkFailure()):
                    continue
                raise LevyrailNetworkError(
                    timed_out=error.timed_out,
                    outcome_unknown=method != "GET" and key is None,
                    attempts=attempts,
                ) from None

            text = response.body.decode("utf-8", errors="replace")
            parsed: object = None
            well_formed = True
            if text != "":
                try:
                    parsed = json.loads(text)
                except ValueError:
                    well_formed = False
            if 200 <= response.status < 300:
                if not well_formed:
                    raise LevyrailError(
                        status=response.status,
                        code="invalid_response",
                        retryable=False,
                        attempts=attempts,
                    )
                return parsed

            retry_after = _seconds(response.headers.get("retry-after"))
            if isinstance(parsed, dict) and isinstance(parsed.get("code"), str):
                retryable = parsed.get("retryable") is True
                if again(ProblemFailure(retryable, retry_after)):
                    continue
                raise LevyrailError(
                    status=response.status,
                    code=parsed["code"],
                    retryable=retryable,
                    attempts=attempts,
                    title=_text(parsed, "title"),
                    detail=_text(parsed, "detail"),
                    remediation=_text(parsed, "remediation"),
                    errors=_field_errors(parsed.get("errors")),
                    retry_after_seconds=retry_after,
                )
            if again(HttpFailure(response.status, retry_after)):
                continue
            raise LevyrailError(
                status=response.status,
                code="unknown",
                retryable=False,
                attempts=attempts,
                retry_after_seconds=retry_after,
            )


def _id(value: str) -> str:
    return quote(value, safe="")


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
