"""The call with its retries (docs/api-spec-v1.md section 1.8), as packages/sdk-ts/src/send.ts.

The transport sends once; this loop sends again only when ``decide_retry`` says so, with the same
``Idempotency-Key`` and the same body, and waits at least what ``Retry-After`` asked. When it stops,
the error raised is the one of the last attempt: it says how many attempts were made and, for a
request that changes state, whether an earlier attempt may have been done (``outcome_unknown``)
and which key to resend it with. The worst case is ``max_retries`` waits of ``max_wait_ms`` each.
"""

from __future__ import annotations

import math
import time
from collections.abc import Callable
from typing import Any

from levyrail._retry import decide_retry
from levyrail._transport import DEFAULT_BASE_URL, Call, Ok, Transport, _NoCredential

_MAX_WAIT_MS = 86_400_000


class Sender:
    def __init__(
        self,
        *,
        api_key: str | _NoCredential,
        base_url: str = DEFAULT_BASE_URL,
        timeout_ms: float = 30_000,
        max_retries: int = 2,
        max_wait_ms: float = 10_000,
        now: Callable[[], float] | None = None,
        new_idempotency_key: Callable[[], str] | None = None,
        sleep: Callable[[float], None] | None = None,
    ) -> None:
        # A number that is not one would make the SDK resend without end, or not wait at all.
        if isinstance(max_retries, bool) or not isinstance(max_retries, int):
            raise ValueError("max_retries must be a whole number from 0 to 10")
        if not 0 <= max_retries <= 10:
            raise ValueError("max_retries must be a whole number from 0 to 10")
        if (
            isinstance(max_wait_ms, bool)
            or not isinstance(max_wait_ms, (int, float))
            or not math.isfinite(max_wait_ms)
            or not 0 <= max_wait_ms <= _MAX_WAIT_MS
        ):
            raise ValueError("max_wait_ms must be a number of milliseconds from 0 to one day")
        self._max_retries = max_retries
        self._max_wait_ms = max_wait_ms
        #: Called with milliseconds; for tests.
        self._sleep = sleep or (lambda ms: time.sleep(ms / 1000))
        self.transport = Transport(
            api_key=api_key,
            base_url=base_url,
            timeout_ms=timeout_ms,
            now=now,
            new_idempotency_key=new_idempotency_key,
        )

    def __repr__(self) -> str:  # never the key
        return "Sender(<api key hidden>)"

    def send(self, call: Call) -> Any:
        # Checked and built once: the same URL, body and key on every attempt.
        req = self.transport.prepare(call)
        earlier_unanswered = False
        attempts = 1
        while True:
            result = self.transport.attempt(req, attempts, earlier_unanswered)
            if isinstance(result, Ok):
                return result.value
            earlier_unanswered = earlier_unanswered or result.unanswered
            decision = decide_retry(
                method=req.method,
                # only a route that honours the key has one (spec 1.6): prepare makes none otherwise
                has_idempotency_key=req.idempotency_key is not None,
                retries_done=attempts - 1,
                max_retries=self._max_retries,
                max_wait_ms=self._max_wait_ms,
                failure=result.failure,
            )
            if not decision.retry or decision.wait_ms is None:
                raise result.error
            self._sleep(decision.wait_ms)
            attempts += 1
