"""The public receipt of a verified action (docs/api-spec-v1.md section 6.6, issue #666), as
packages/sdk-ts/src/public.ts.

Whoever holds the link reads it: no client and no key, and the request carries no credential at
all. The id is checked before anything is sent; the answer is the API's, unchanged (amounts stay
decimal strings, a pending cost stays pending). A 404 is the API's generic ``not_found``, never
retried: the SDK cannot tell an id that was never public from one withdrawn or no longer eligible,
by design.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from typing import cast

from levyrail import schemas as s
from levyrail._send import Sender
from levyrail._transport import DEFAULT_BASE_URL, NO_CREDENTIAL, Call

#: 128 random bits in base64url, as the API mints them (packages/contracts ``PublicId``).
_PUBLIC_ID = re.compile(r"[A-Za-z0-9_-]{21}[AQgw]")


def get_public_receipt(
    public_id: str,
    *,
    base_url: str = DEFAULT_BASE_URL,
    timeout_ms: float = 30_000,
    max_retries: int = 2,
    max_wait_ms: float = 10_000,
    now: Callable[[], float] | None = None,
    sleep: Callable[[float], None] | None = None,
) -> s.PublicReceiptV1:
    """``GET /public/receipts/{public_id}``, retried as every read is (spec 1.8). An id that is not
    22 characters of base64url, and any option ``Client`` would refuse, is a ``ValueError`` before
    a request is made."""
    if not isinstance(public_id, str) or not _PUBLIC_ID.fullmatch(public_id):
        raise ValueError("a public_id is 22 characters of base64url")
    sender = Sender(
        api_key=NO_CREDENTIAL,
        base_url=base_url,
        timeout_ms=timeout_ms,
        max_retries=max_retries,
        max_wait_ms=max_wait_ms,
        now=now,
        sleep=sleep,
    )
    return cast("s.PublicReceiptV1", sender.send(Call("GET", f"/public/receipts/{public_id}")))
