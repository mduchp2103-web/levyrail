"""When the SDK may send a request again (docs/api-spec-v1.md section 1.8).

The rule is the spec's and nothing more: a client may resend any ``GET``, and a ``POST`` that
carries an ``Idempotency-Key``, after a network error, a timeout or a problem with
``retryable: true``. It never resends a request that changes state and has no key, and it never
retries sooner than ``Retry-After`` says. ``tests/contract/vectors/retry.json`` lists the cases;
every SDK gives the same answer for each.
"""

from __future__ import annotations

import datetime
import math
import random as _random
import re
from collections.abc import Callable
from dataclasses import dataclass


@dataclass(frozen=True)
class NetworkFailure:
    """No answer: the connection failed or the request timed out."""


@dataclass(frozen=True)
class ProblemFailure:
    """An ``application/problem+json`` answer."""

    retryable: bool
    retry_after_seconds: int | None = None
    #: ``Retry-After`` was there and could not be read.
    retry_after_unreadable: bool = False


@dataclass(frozen=True)
class HttpFailure:
    """An error answer without a problem body: a proxy or a gateway in front of the API."""

    status: int
    retry_after_seconds: int | None = None
    retry_after_unreadable: bool = False


Failure = NetworkFailure | ProblemFailure | HttpFailure


@dataclass(frozen=True)
class RetryDecision:
    retry: bool
    #: How long to wait before the retry, when there is one.
    wait_ms: int | None = None
    #: Why not: ``no_retries_left``, ``not_safe_to_resend``, ``not_retryable``,
    #: ``retry_after_too_long`` or ``retry_after_unreadable``.
    reason: str | None = None


_SAFE_TO_REPEAT = frozenset({"GET", "HEAD"})
#: Gateway answers that carry no problem body but say "try again".
_TRANSIENT_HTTP = frozenset({429, 502, 503, 504})
_BASE_BACKOFF_MS = 250


def decide_retry(
    *,
    method: str,
    has_idempotency_key: bool,
    retries_done: int,
    max_retries: int,
    max_wait_ms: int,
    failure: Failure,
    random: Callable[[], float] | None = None,
) -> RetryDecision:
    """Whether to send the request again, and after how long."""
    if retries_done >= max_retries:
        return RetryDecision(False, reason="no_retries_left")
    # The one rule that protects against doing something twice (hard rule 5).
    if method.upper() not in _SAFE_TO_REPEAT and not has_idempotency_key:
        return RetryDecision(False, reason="not_safe_to_resend")

    if isinstance(failure, ProblemFailure) and not failure.retryable:
        return RetryDecision(False, reason="not_retryable")
    if isinstance(failure, HttpFailure) and failure.status not in _TRANSIENT_HTTP:
        return RetryDecision(False, reason="not_retryable")

    # The server asked for a wait this SDK cannot read: retrying sooner than it meant is the one
    # thing it must not do, so the caller decides.
    if not isinstance(failure, NetworkFailure) and failure.retry_after_unreadable:
        return RetryDecision(False, reason="retry_after_unreadable")

    asked = None if isinstance(failure, NetworkFailure) else failure.retry_after_seconds
    if asked is not None:
        # Never sooner than the server asked; and not for hours (a daily quota): that is the
        # caller's to handle.
        if asked * 1000 > max_wait_ms:
            return RetryDecision(False, reason="retry_after_too_long")
        return RetryDecision(True, wait_ms=asked * 1000)
    draw = (random or _random.random)()
    exponential = _BASE_BACKOFF_MS * 2**retries_done
    jittered = exponential * (0.5 + draw / 2)
    # a half rounds upward (``round`` would round it to the even number)
    return RetryDecision(True, wait_ms=min(max_wait_ms, math.floor(jittered + 0.5)))


@dataclass(frozen=True)
class RetryAfter:
    """What ``Retry-After`` says: ``seconds``, or that it is ``unreadable``."""

    seconds: int | None = None
    unreadable: bool = False


_SECONDS = re.compile(r"[0-9]{1,9}")
_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
#: The one HTTP-date form a server must send (RFC 9110 section 5.6.7, IMF-fixdate).
_HTTP_DATE = re.compile(
    r"(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), ([0-9]{2}) ([A-Z][a-z]{2}) ([0-9]{4}) "
    r"([0-9]{2}):([0-9]{2}):([0-9]{2}) GMT"
)


def parse_retry_after(header: str | None, now_ms: float) -> RetryAfter | None:
    """``Retry-After`` is whole seconds (up to nine digits) or an HTTP date in the preferred form
    (year 1970 or later); a date is worth the whole seconds until it, rounded up, and nothing once
    it has passed. Anything else is unreadable, which ends the retrying (spec section 1.8,
    ``tests/contract/vectors/retry-after.json``). ``None`` is no header."""
    if header is None:
        return None
    value = header.strip(" \t")  # white space in a header value is a space or a tab (RFC 9110)
    if _SECONDS.fullmatch(value):
        return RetryAfter(seconds=int(value))
    m = _HTTP_DATE.fullmatch(value)
    if m is not None and int(m.group(3)) >= 1970:
        try:
            at = datetime.datetime(
                int(m.group(3)),
                _MONTHS.index(m.group(2)) + 1,
                int(m.group(1)),
                int(m.group(4)),
                int(m.group(5)),
                int(m.group(6)),
                tzinfo=datetime.timezone.utc,
            )
        except ValueError:  # no such month, 31 February, hour 24, minute or second 60 or more
            return RetryAfter(unreadable=True)
        return RetryAfter(seconds=max(0, math.ceil((at.timestamp() * 1000 - now_ms) / 1000)))
    return RetryAfter(unreadable=True)
