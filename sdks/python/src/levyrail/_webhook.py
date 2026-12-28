"""Checks a webhook from Levyrail as Standard Webhooks signs it (ADR-028 §2.4; docs/api-spec-v1.md
§4.19). The same steps, order and results as the TypeScript SDK (packages/sdk-ts/src/webhook.ts),
which the shared vectors of tests/contract/fixtures/webhooks/vectors.json hold together.

A verified webhook is a notification that Levyrail sent this body, never evidence of what happened
to an action: read the action with your own key when you need its state."""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import re
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

WEBHOOK_SCHEMA = "levyrail.webhook.v1"
#: A timestamp further than this from the receiver's clock is refused (ADR-028 §2.4).
WEBHOOK_TOLERANCE_SECONDS = 300

WebhookReason = Literal[
    "missing_headers",
    "bad_timestamp",
    "timestamp_out_of_tolerance",
    "no_matching_signature",
    "bad_body",
]

_B64 = re.compile(r"[A-Za-z0-9+/]*={0,2}")
_TS = re.compile(r"[0-9]{1,12}")


@dataclass(frozen=True)
class WebhookCheck:
    """`ok` with `id`, `timestamp` and `event`, or not `ok` with a `reason`."""

    ok: bool
    reason: WebhookReason | None = None
    id: str | None = None
    timestamp: int | None = None
    event: dict[str, Any] | None = None


def _b64(text: str) -> bytes | None:
    if not _B64.fullmatch(text) or len(text) % 4 != 0:
        return None
    try:
        return base64.b64decode(text, validate=True)
    except binascii.Error:
        return None


def _secret_bytes(secret: str) -> bytes:
    key = _b64(secret[6:] if secret.startswith("whsec_") else secret)
    if key is None or not 24 <= len(key) <= 64:
        raise ValueError("a webhook secret is `whsec_` and the base64 of 24 to 64 bytes")
    return key


def _header(headers: Mapping[str, Any], name: str) -> str | None:
    for k, v in headers.items():
        if isinstance(k, str) and k.lower() == name:
            return v if isinstance(v, str) else None
    return None


def _no_constant(name: str) -> Any:
    raise ValueError(f"{name} is not JSON")


def verify_webhook(
    headers: Mapping[str, Any],
    body: bytes | str,
    secrets: Sequence[str],
    *,
    now: float | None = None,
    tolerance_seconds: int = WEBHOOK_TOLERANCE_SECONDS,
) -> WebhookCheck:
    """Checks the three `webhook-*` headers against `body`, the exact bytes received. Accepts when
    the timestamp is within the tolerance of `now` (Unix seconds; default: the clock), one `v1`
    signature matches one of `secrets` (constant-time), and the body is a v1 event whose `id` is
    the `webhook-id`. Raises `ValueError` only for a malformed secret, or a tolerance that is not a
    whole number of seconds, 0 or more.

    Then drop a repeat by `id`: a retry keeps it, and two of your endpoints get the same id for one
    event. Order events by `occurred_at`, never by arrival."""
    if len(secrets) == 0:
        raise ValueError("at least one secret is required")
    if not isinstance(tolerance_seconds, int) or tolerance_seconds < 0:
        raise ValueError("tolerance_seconds must be a whole number of seconds, 0 or more")
    keys = [_secret_bytes(s) for s in secrets]
    wid = _header(headers, "webhook-id")
    ts_text = _header(headers, "webhook-timestamp")
    signatures = _header(headers, "webhook-signature")
    if wid is None or ts_text is None or signatures is None or wid == "":
        return WebhookCheck(ok=False, reason="missing_headers")
    if not _TS.fullmatch(ts_text):
        return WebhookCheck(ok=False, reason="bad_timestamp")
    timestamp = int(ts_text)
    clock = int((time.time() if now is None else now) // 1)
    if abs(clock - timestamp) > tolerance_seconds:
        return WebhookCheck(ok=False, reason="timestamp_out_of_tolerance")

    if isinstance(body, str):
        # a lone surrogate becomes U+FFFD, as TextEncoder does in the TypeScript SDK
        raw = body.encode("utf-16", "surrogatepass").decode("utf-16", "replace").encode("utf-8")
    else:
        raw = bytes(body)
    signed = f"{wid}.{ts_text}.".encode() + raw
    given = [
        g
        for s in signatures.split(" ")
        if s.startswith("v1,")
        for g in [_b64(s[3:])]
        if g is not None and len(g) == 32
    ]
    matched = False
    for key in keys:
        expected = hmac.new(key, signed, hashlib.sha256).digest()
        for g in given:
            if hmac.compare_digest(g, expected):
                matched = True
    if not matched:
        return WebhookCheck(ok=False, reason="no_matching_signature")

    try:
        # NaN and Infinity are not JSON: refused, as JavaScript's JSON.parse refuses them
        event = json.loads(raw.decode("utf-8"), parse_constant=_no_constant)
    except (UnicodeDecodeError, ValueError, RecursionError):  # a body nested too deep is no event
        return WebhookCheck(ok=False, reason="bad_body")
    if (
        not isinstance(event, dict)
        or event.get("schema") != WEBHOOK_SCHEMA
        or event.get("id") != wid
        or not isinstance(event.get("type"), str)
        or not isinstance(event.get("occurred_at"), str)
    ):
        return WebhookCheck(ok=False, reason="bad_body")
    return WebhookCheck(ok=True, id=wid, timestamp=timestamp, event=event)
