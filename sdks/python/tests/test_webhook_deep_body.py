"""A signed body nested too deep for the JSON reader is not an event: ``bad_body``, not an
exception out of ``verify_webhook`` (Fable audit round 6, a nit). The signature is checked first,
so only the holder of a secret can send one."""

from __future__ import annotations

import base64
import hashlib
import hmac
import time

from levyrail import verify_webhook

SECRET_BYTES = bytes(range(32))
SECRET = "whsec_" + base64.b64encode(SECRET_BYTES).decode()


def test_a_deeply_nested_signed_body_is_a_bad_body_not_an_exception() -> None:
    body = b"[" * 200_000 + b"]" * 200_000
    wid, ts = "evt_1", str(int(time.time()))
    sig = base64.b64encode(
        hmac.new(SECRET_BYTES, f"{wid}.{ts}.".encode() + body, hashlib.sha256).digest()
    ).decode()
    headers = {"webhook-id": wid, "webhook-timestamp": ts, "webhook-signature": f"v1,{sig}"}
    check = verify_webhook(headers, body, [SECRET])
    assert (check.ok, check.reason) == (False, "bad_body")
