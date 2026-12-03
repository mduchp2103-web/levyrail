"""When the SDK may send a request again (docs/api-spec-v1.md section 1.8), as
packages/sdk-ts/src/retry.ts: any ``GET``, and a ``POST`` that carries an ``Idempotency-Key``, after
a network error, a timeout or a problem with ``retryable: true``; never a request that changes state
and has no key (``POST /v1/kill-switch`` included: the safe side), never sooner than
``Retry-After``. ``tests/contract/vectors/retry.json`` and ``retry-after.json`` list the cases."""

from __future__ import annotations

import calendar
import math
import random as _random
import re
import sys
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal, TypeGuard


@dataclass(frozen=True)
class NetworkFailure:
    """No answer: the connection failed or the request timed out."""


@dataclass(frozen=True)
class ProblemFailure:
    """An ``application/problem+json`` answer."""

    retryable: bool
    retry_after_seconds: float | None = None
    #: ``Retry-After`` was there and could not be read.
    retry_after_unreadable: bool = False


@dataclass(frozen=True)
class HttpFailure:
    """An error answer without a problem body: a proxy or a gateway in front of the API."""

    status: int
    retry_after_seconds: float | None = None
    retry_after_unreadable: bool = False


Failure = NetworkFailure | ProblemFailure | HttpFailure
Reason = Literal[
    "no_retries_left",
    "not_safe_to_resend",
    "not_retryable",
    "retry_after_too_long",
    "retry_after_unreadable",
    "invalid_input",  # a number that is not valid: nothing is sent again
]


@dataclass(frozen=True)
class RetryDecision:
    """``retry`` with ``wait_ms``, or no retry with its ``reason``."""

    retry: bool
    wait_ms: int | None = None
    reason: Reason | None = None


_SAFE_TO_REPEAT = frozenset({"GET", "HEAD"})
#: Gateway answers that carry no problem body but say "try again".
_TRANSIENT_HTTP = frozenset({429, 502, 503, 504})
_BASE_BACKOFF_MS = 250
_MAX_TIMER_MS = 2_147_483_647  # the largest delay a JavaScript timer takes, as in the TS SDK


def _is_number(n: object) -> TypeGuard[float]:
    """A finite int or float, not a bool; an int too large for a float (10**400) is not one."""
    if isinstance(n, bool) or not isinstance(n, (int, float)):
        return False
    if isinstance(n, int):
        return abs(n) <= sys.float_info.max  # math.isfinite would raise OverflowError
    return math.isfinite(n)


def _is_count(n: object) -> bool:
    """A whole number of 0 or more up to 2^53 - 1 (``2.0`` too, as in JavaScript)."""
    return _is_number(n) and float(n).is_integer() and 0 <= n <= 2**53 - 1


def decide_retry(
    *,
    method: str,
    has_idempotency_key: bool,
    retries_done: float,
    max_retries: float,
    max_wait_ms: float,
    failure: Failure,
    random: Callable[[], float] | None = None,
) -> RetryDecision:
    """Whether to send the request again, and after how long."""
    # A number that is not valid never lets a request go again, or sooner than asked.
    if not (
        _is_count(max_retries)
        and _is_count(retries_done)
        and _is_number(max_wait_ms)
        and 0 <= max_wait_ms <= _MAX_TIMER_MS
    ):
        return RetryDecision(False, reason="invalid_input")
    # The rule that protects against doing something twice (hard rule 5), said first: raising
    # max_retries cannot make this request safe.
    verb = method.upper()
    if verb not in _SAFE_TO_REPEAT and not (verb == "POST" and has_idempotency_key):
        return RetryDecision(False, reason="not_safe_to_resend")
    if retries_done >= max_retries:
        return RetryDecision(False, reason="no_retries_left")
    if isinstance(failure, ProblemFailure) and not failure.retryable:
        return RetryDecision(False, reason="not_retryable")
    if isinstance(failure, HttpFailure) and failure.status not in _TRANSIENT_HTTP:
        return RetryDecision(False, reason="not_retryable")

    asked = None
    if not isinstance(failure, NetworkFailure):
        asked = failure.retry_after_seconds
        # A wait the SDK cannot read (or negative, NaN, infinite): the caller decides.
        if failure.retry_after_unreadable or not (
            asked is None or (_is_number(asked) and asked >= 0)
        ):
            return RetryDecision(False, reason="retry_after_unreadable")
    if asked is not None:
        # Never sooner than the server asked; and not for hours (a daily quota): the caller's.
        # Compared as TypeScript does first (a product that overflows to infinity is too long,
        # and ``math.ceil`` of infinity raises), then after rounding up: that is the wait sent.
        raw = asked * 1000
        if raw > max_wait_ms:
            return RetryDecision(False, reason="retry_after_too_long")
        wait = math.ceil(raw)
        if wait > max_wait_ms:
            return RetryDecision(False, reason="retry_after_too_long")
        return RetryDecision(True, wait_ms=wait)
    drawn = (random or _random.random)()
    # In [0, 1): a source outside it, or NaN, must not make the wait longer or shorter than meant.
    # A source that does not return a number at all counts as a half too.
    unusable = (
        isinstance(drawn, bool)
        or not isinstance(drawn, (int, float))
        or (isinstance(drawn, float) and math.isnan(drawn))
    )
    r = 0.5 if unusable else min(max(drawn, 0.0), 1 - sys.float_info.epsilon)
    # A float power, as in JavaScript: 2 ** 1100 is infinity there (and then the cap), where an
    # exact int would raise OverflowError.
    exponential = math.inf if retries_done >= 1024 else _BASE_BACKOFF_MS * 2.0**retries_done
    jittered = exponential * (0.5 + r / 2)
    # a half rounds upward, as Math.round (``round`` would round it to the even number)
    if math.isinf(jittered):
        return RetryDecision(True, wait_ms=math.floor(max_wait_ms))
    return RetryDecision(True, wait_ms=math.floor(min(max_wait_ms, math.floor(jittered + 0.5))))


@dataclass(frozen=True)
class RetryAfter:
    """What a ``Retry-After`` header says: ``seconds`` to wait, or that it is ``unreadable``."""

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
    """Whole seconds (up to nine digits) or an HTTP date in the preferred form (year 1970 or
    later), worth the whole seconds until it, rounded up, and 0 once passed. Anything else is
    unreadable, which ends the retrying. ``None`` is no header."""
    if header is None:
        return None
    value = header.strip(" \t")  # white space in a header value is a space or a tab (RFC 9110)
    if _SECONDS.fullmatch(value):
        return RetryAfter(seconds=int(value))
    m = _HTTP_DATE.fullmatch(value)
    # Without a clock a date is worth nothing; a number of seconds does not need one.
    if m is not None and m.group(2) in _MONTHS and _is_number(now_ms):
        day, year, hour, minute, second = (int(m.group(i)) for i in (1, 3, 4, 5, 6))
        month = _MONTHS.index(m.group(2)) + 1
        # 31 February, hour 24, a minute or a second of 60: no such moment
        if (
            year >= 1970
            and 1 <= day <= calendar.monthrange(year, month)[1]
            and max(hour - 23, minute - 59, second - 59) <= 0
        ):
            at_ms = calendar.timegm((year, month, day, hour, minute, second)) * 1000
            return RetryAfter(seconds=max(0, math.ceil((at_ms - now_ms) / 1000)))
    return RetryAfter(unreadable=True)
