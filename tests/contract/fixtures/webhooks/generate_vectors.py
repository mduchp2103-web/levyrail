"""Writes vectors.json: the shared cases of verifyWebhook (packages/sdk-ts) and verify_webhook
(sdks/python), ADR-028 §2.4. Test secrets only. Run: python3 generate_vectors.py"""

import base64
import hashlib
import hmac
import json
from pathlib import Path

OUT = Path(__file__).with_name("vectors.json")


def sig(secret, wid, ts, body: bytes):
    key = base64.b64decode(secret[6:])
    return (
        "v1,"
        + base64.b64encode(
            hmac.new(key, f"{wid}.{ts}.".encode() + body, hashlib.sha256).digest()
        ).decode()
    )


A = "whsec_" + base64.b64encode(bytes(range(1, 33))).decode()
B = "whsec_" + base64.b64encode(bytes(range(101, 133))).decode()
T = 1765893610
WID = "execution:01900000-0000-7000-8000-0000000000e1"
body = json.dumps(
    {
        "schema": "levyrail.webhook.v1",
        "id": WID,
        "type": "action.execution",
        "occurred_at": "2025-12-16T14:00:10.000Z",
        "action_id": "01900000-0000-7000-8000-0000000000a1",
        "action_type": "cms.publish_post",
        "state": "SUCCEEDED",
        "receipt_url": "https://app.levyrail.com/actions/01900000-0000-7000-8000-0000000000a1/receipt",
    },
    separators=(",", ":"),
)
b = body.encode()


def H(wid=WID, ts=T, s=None, sec=A, raw=b):
    return {
        "webhook-id": wid,
        "webhook-timestamp": str(ts),
        "webhook-signature": s if s is not None else sig(sec, wid, ts, raw),
    }


cases = []


def add(
    name,
    headers,
    body_text=None,
    body_b64=None,
    secrets=(A,),
    now=T,
    ok=False,
    reason=None,
):
    c = {
        "name": name,
        "headers": headers,
        "secrets": list(secrets),
        "now": now,
        "expect": {"ok": ok} if ok else {"ok": False, "reason": reason},
    }
    if body_b64 is not None:
        c["body_base64"] = body_b64
    else:
        c["body"] = body_text
    cases.append(c)


# Standard Webhooks published vector: the signature matches; its body is not a Levyrail event
PUB = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"
add(
    "Standard Webhooks published vector: the signature matches, the body is not a v1 event",
    {
        "webhook-id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
        "webhook-timestamp": "1614265330",
        "webhook-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
    },
    body_text='{"test": 2432232314}',
    secrets=(PUB,),
    now=1614265330,
    reason="bad_body",
)
add(
    "Standard Webhooks published vector with one byte changed",
    {
        "webhook-id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
        "webhook-timestamp": "1614265330",
        "webhook-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
    },
    body_text='{"test": 2432232315}',
    secrets=(PUB,),
    now=1614265330,
    reason="no_matching_signature",
)
add("a v1 event signed with the secret", H(), body, ok=True)
add("upper-case header names", {k.title(): v for k, v in H().items()}, body, ok=True)
add(
    "signed with the old secret while both are given",
    H(sec=B),
    body,
    secrets=(A, B),
    ok=True,
)
add(
    "signed with the old secret once it is no longer given",
    H(sec=B),
    body,
    secrets=(A,),
    reason="no_matching_signature",
)
add(
    "two signatures, the second one matches",
    H(s=sig(B, WID, T, b) + " " + sig(A, WID, T, b)),
    body,
    ok=True,
)
add(
    "a v2 signature only",
    H(s="v2," + sig(A, WID, T, b)[3:]),
    body,
    reason="no_matching_signature",
)
add(
    "one byte of the body changed",
    H(),
    body.replace("SUCCEEDED", "SUCCEEDEE"),
    reason="no_matching_signature",
)
add(
    "another webhook-id than the one signed",
    H(s=sig(A, WID, T, b), wid="execution:01900000-0000-7000-8000-0000000000e2"),
    body,
    reason="no_matching_signature",
)
add("exactly 300 seconds old", H(), body, now=T + 300, ok=True)
add("exactly 300 seconds in the future", H(), body, now=T - 300, ok=True)
add(
    "two signatures for two secrets, both given",
    H(s=sig(B, WID, T, b) + " " + sig(A, WID, T, b)),
    body,
    secrets=(A, B),
    ok=True,
)
add(
    "two signatures, neither made with a given secret",
    H(s=sig(B, WID, T, b) + " " + sig(B, WID, T, b[:-1])),
    body,
    secrets=(A,),
    reason="no_matching_signature",
)
add(
    "a v1 signature cut to 16 bytes",
    H(
        s="v1,"
        + base64.b64encode(base64.b64decode(sig(A, WID, T, b)[3:])[:16]).decode()
    ),
    body,
    reason="no_matching_signature",
)
add("a v1 entry with no value", H(s="v1,"), body, reason="no_matching_signature")
add(
    "300 seconds and 1 old", H(), body, now=T + 301, reason="timestamp_out_of_tolerance"
)
add(
    "300 seconds and 1 in the future",
    H(),
    body,
    now=T - 301,
    reason="timestamp_out_of_tolerance",
)
add(
    "no webhook-signature",
    {k: v for k, v in H().items() if k != "webhook-signature"},
    body,
    reason="missing_headers",
)
add(
    "an empty webhook-id", H(wid="", s=sig(A, "", T, b)), body, reason="missing_headers"
)
add(
    "a timestamp that is not digits",
    {**H(), "webhook-timestamp": "1765893610.5"},
    body,
    reason="bad_timestamp",
)
add(
    "a negative timestamp",
    {**H(), "webhook-timestamp": "-1765893610"},
    body,
    reason="bad_timestamp",
)


def signed(text=None, raw=None, wid=WID):
    raw = raw if raw is not None else text.encode()
    return H(wid=wid, s=sig(A, wid, T, raw))


other = body.replace(WID, "execution:01900000-0000-7000-8000-0000000000e9")
add(
    "signed, but the body's id is not the webhook-id",
    signed(other),
    other,
    reason="bad_body",
)
v2 = body.replace("levyrail.webhook.v1", "levyrail.webhook.v2")
add("signed, another schema", signed(v2), v2, reason="bad_body")
add("signed, a JSON array", signed("[1]"), "[1]", reason="bad_body")
add("signed, not JSON", signed("ok"), "ok", reason="bad_body")
nan = body[:-1] + ',"x":NaN}'
add("signed, NaN in the body", signed(nan), nan, reason="bad_body")
bom = b"\xef\xbb\xbf" + b
add(
    "signed, a byte order mark before the JSON",
    signed(raw=bom),
    body_b64=base64.b64encode(bom).decode(),
    reason="bad_body",
)
bad = b[:10] + b"\xff" + b[10:]
add(
    "signed, not UTF-8",
    signed(raw=bad),
    body_b64=base64.b64encode(bad).decode(),
    reason="bad_body",
)
DOC = {
    "_comment": (
        "ADR-028 §2.4 (spec §4.19): shared vectors of verifyWebhook (packages/sdk-ts) and "
        "verify_webhook (sdks/python). Secrets are test values. Made by generate_vectors.py; "
        "edit only with both SDKs."
    ),
    "cases": cases,
}
OUT.write_text(json.dumps(DOC, indent=2, ensure_ascii=False) + "\n", "utf-8")
print(len(cases))
