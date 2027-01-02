"""Errors of the SDK. A caller branches on ``code`` (docs/api-spec-v1.md section 1.7), never on
``title`` or ``detail``, and never on the message: nothing here ever contains the API key."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

_CODE_SHAPE = re.compile(r"[A-Za-z0-9_.:-]{1,64}")
# The API's words for a fault: lowercase letters and underscores only, so no key, token, id or
# customer text has this shape (same rule as the TypeScript SDK).
_WORD_SHAPE = re.compile(r"[a-z]{1,20}(?:_[a-z]{1,20}){0,5}")


@dataclass(frozen=True)
class FieldError:
    """One entry of ``errors[]`` of a ``validation_failed`` problem."""

    path: str
    message: str


def _rebuild(cls: type[BaseException], args: tuple[object, ...], state: dict[str, object]) -> Any:
    """Rebuild an error for ``pickle`` and ``copy``. The constructors take keyword-only fields, so
    the default reconstruction (``cls(*args)``) fails; every field comes back, ``idempotency_key``
    and ``outcome_unknown`` included (recovering from an unknown outcome depends on them)."""
    e = cls.__new__(cls)
    e.args = args
    e.__dict__.update(state)
    return e


class LevyrailError(Exception):
    """An answer of the API that is a problem (RFC 9457 ``application/problem+json``), or an answer
    the SDK cannot use (``unknown``, ``invalid_response``, ``unexpected_redirect``), or a list
    longer than the pages ``list_all`` may read (``page_limit_reached``)."""

    def __init__(
        self,
        *,
        status: int,
        code: str,
        retryable: bool,
        attempts: int,
        title: str | None = None,
        detail: str | None = None,
        remediation: str | None = None,
        errors: tuple[FieldError, ...] | None = None,
        scope: str | None = None,
        limit: str | None = None,
        held: str | None = None,
        reason: str | None = None,
        retry_after_seconds: int | None = None,
        outcome_unknown: bool = False,
        idempotency_key: str | None = None,
    ) -> None:
        # The message names the code only when it has the shape of one: a hostile or broken server
        # cannot put its own lines into a log through it (R6PY-8). ``self.code`` stays as sent.
        shown = code if _CODE_SHAPE.fullmatch(code) else "invalid_code"
        # ``detail`` is free text and may echo what the caller sent: only a word of the API's own
        # (``invalid_parent``) is named, never a key, token or id (R7TS-12). ``self.detail`` stays
        # as sent.
        why = f": {detail}" if isinstance(detail, str) and _WORD_SHAPE.fullmatch(detail) else ""
        super().__init__(f"{shown}{why} ({status})")
        #: The problem ``code``: an open set, so a code this SDK does not know is still a string.
        self.code = code
        self.status = status
        #: The server's word on whether the same request may succeed later (spec section 1.8).
        self.retryable = retryable
        #: How many times the SDK sent the request (1 when it was not retried).
        self.attempts = attempts
        self.title = title
        self.detail = detail
        self.remediation = remediation
        self.errors = errors
        #: Of a ``kill_switch_active``: which switch applies, ``global``, ``org`` or ``api_key``.
        self.scope = scope
        #: Of a ``wallet_limit_exceeded``: ``per_payment``, ``per_day`` or ``per_month``.
        self.limit = limit
        #: Of a ``wallet_limit_exceeded`` for ``per_day`` or ``per_month``: what pending proposals
        #: hold of that limit, in atomic units of the asset. A decimal string: use ``int(held)``.
        self.held = held
        #: Of a ``not_undoable``: why the action cannot be undone, e.g. ``type_has_no_undo``
        #: (spec section 4.1b).
        self.reason = reason
        #: Seconds the server asked to wait, from ``Retry-After``.
        self.retry_after_seconds = retry_after_seconds
        #: The request changes state and the answer is not one the API itself gave (a gateway
        #: error with no problem body): the server may have done it. Settle it by reading; resend
        #: only a create, with ``idempotency_key``. A 4xx problem of the API is a refusal.
        self.outcome_unknown = outcome_unknown
        #: The ``Idempotency-Key`` the call carried: resend with this one, never with a new one.
        self.idempotency_key = idempotency_key

    def __reduce__(self) -> tuple[Any, ...]:
        return (_rebuild, (type(self), self.args, dict(self.__dict__)))


class LevyrailNetworkError(Exception):
    """No answer arrived: the connection failed or the request timed out.

    For a request that changes state the outcome is **unknown**: the server may have done it,
    whatever the number of attempts and whether or not the call carried an ``Idempotency-Key``. A
    key makes a resend safe, so the error hands it back (``idempotency_key``): resend a create with
    that key, and settle any other request by reading, never by repeating it (spec section 1.8,
    hard rule 5).
    """

    def __init__(
        self,
        *,
        timed_out: bool,
        outcome_unknown: bool,
        attempts: int,
        idempotency_key: str | None = None,
    ) -> None:
        super().__init__("the request timed out" if timed_out else "the request could not be sent")
        self.timed_out = timed_out
        #: True for any request that changes state: it may have been done. A read has nothing to
        #: settle.
        self.outcome_unknown = outcome_unknown
        self.attempts = attempts
        #: The ``Idempotency-Key`` the call carried, when it carried one.
        self.idempotency_key = idempotency_key

    def __reduce__(self) -> tuple[Any, ...]:
        return (_rebuild, (type(self), self.args, dict(self.__dict__)))
