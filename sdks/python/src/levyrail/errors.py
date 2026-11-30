"""Errors of the SDK. Branch on ``code`` (docs/api-spec-v1.md section 1.7), never on the message:
nothing here ever contains the API key."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class FieldError:
    """One entry of ``errors`` of a ``validation_failed`` problem."""

    path: str
    message: str


class LevyrailError(Exception):
    """An answer of the API that is a problem (RFC 9457 ``application/problem+json``)."""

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
        retry_after_seconds: int | None = None,
    ) -> None:
        super().__init__(f"{code} ({status})")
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
        #: Seconds the server asked to wait, from ``Retry-After``.
        self.retry_after_seconds = retry_after_seconds


class LevyrailNetworkError(Exception):
    """No answer arrived: the connection failed or the request timed out.

    For a request that changes state the outcome is **unknown**: the server may have done it. The
    SDK resends such a request only with the same ``Idempotency-Key`` (spec section 1.8);
    ``outcome_unknown`` says whether this one had no such protection, so the caller must settle it
    by reading, never by repeating it.
    """

    def __init__(self, *, timed_out: bool, outcome_unknown: bool, attempts: int) -> None:
        super().__init__("the request timed out" if timed_out else "the request could not be sent")
        self.timed_out = timed_out
        #: True for a request that changes state and carried no ``Idempotency-Key``.
        self.outcome_unknown = outcome_unknown
        self.attempts = attempts
