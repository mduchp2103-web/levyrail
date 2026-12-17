"""verify_webhook (ADR-028 §2.4, spec §4.19, AC-S1) against the shared vectors of
tests/contract/fixtures/webhooks/vectors.json (test secrets only, made by generate_vectors.py), the
same cases the TypeScript SDK passes (packages/sdk-ts/test/webhook.test.ts)."""

from __future__ import annotations

import base64
import json
from pathlib import Path
from typing import Any

import pytest

from levyrail import WEBHOOK_SCHEMA, WEBHOOK_TOLERANCE_SECONDS, verify_webhook

FIXTURES = Path(__file__).resolve().parents[3] / "tests" / "contract" / "fixtures" / "webhooks"
CASES: list[dict[str, Any]] = json.loads((FIXTURES / "vectors.json").read_text("utf-8"))["cases"]
VALID: dict[str, Any] = next(c for c in CASES if c["name"] == "a v1 event signed with the secret")


def name(case: dict[str, Any]) -> str:
    return str(case["name"])


def body_of(case: dict[str, Any]) -> bytes | str:
    if "body_base64" in case:
        return base64.b64decode(case["body_base64"])
    return str(case["body"])


@pytest.mark.parametrize("case", CASES, ids=name)
def test_shared_vector(case: dict[str, Any]) -> None:
    r = verify_webhook(case["headers"], body_of(case), case["secrets"], now=case["now"])
    assert r.ok is case["expect"]["ok"]
    if r.ok:
        assert r.event is not None
        assert r.event["schema"] == WEBHOOK_SCHEMA
        assert r.event["id"] == r.id
    else:
        assert r.reason == case["expect"]["reason"]


def test_bytes_and_text_agree() -> None:
    for case in CASES:
        if "body" not in case:
            continue
        as_text = verify_webhook(case["headers"], case["body"], case["secrets"], now=case["now"])
        as_bytes = verify_webhook(
            case["headers"], case["body"].encode("utf-8"), case["secrets"], now=case["now"]
        )
        assert as_text == as_bytes, case["name"]


def test_tolerance() -> None:
    assert WEBHOOK_TOLERANCE_SECONDS == 300
    body = body_of(VALID)

    def at(s: int, **kw: Any) -> bool:
        return verify_webhook(
            VALID["headers"], body, VALID["secrets"], now=VALID["now"] + s, **kw
        ).ok

    assert at(300)
    assert not at(301)
    assert at(301, tolerance_seconds=400)
    assert not at(61, tolerance_seconds=60)


def test_returns_the_timestamp() -> None:
    r = verify_webhook(VALID["headers"], body_of(VALID), VALID["secrets"], now=VALID["now"])
    assert r.ok
    assert r.timestamp == VALID["now"]


def test_raises_only_for_a_bad_secret() -> None:
    with pytest.raises(ValueError):
        verify_webhook(VALID["headers"], body_of(VALID), [], now=VALID["now"])
    with pytest.raises(ValueError):
        verify_webhook(VALID["headers"], body_of(VALID), ["whsec_not base64"], now=VALID["now"])
    short = "whsec_" + base64.b64encode(bytes(16)).decode()
    with pytest.raises(ValueError):
        verify_webhook(VALID["headers"], body_of(VALID), [short], now=VALID["now"])
    r = verify_webhook({"webhook-signature": "v1,@@@", "webhook-id": "x"}, "{", VALID["secrets"])
    assert (r.ok, r.reason) == (False, "missing_headers")


def test_a_timestamp_with_a_trailing_newline_is_bad_like_in_typescript() -> None:
    headers = {
        **VALID["headers"],
        "webhook-timestamp": VALID["headers"]["webhook-timestamp"] + "\n",
    }
    r = verify_webhook(headers, body_of(VALID), VALID["secrets"], now=VALID["now"])
    assert (r.ok, r.reason) == (False, "bad_timestamp")


def test_a_string_body_with_a_lone_surrogate_is_a_result_not_an_exception() -> None:
    r = verify_webhook(
        VALID["headers"], str(VALID["body"]) + "\ud800", VALID["secrets"], now=VALID["now"]
    )
    assert (r.ok, r.reason) == (False, "no_matching_signature")


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), -1, 1.5])
def test_a_tolerance_that_is_not_a_whole_non_negative_number_is_refused(bad: float) -> None:
    with pytest.raises(ValueError):
        verify_webhook(
            VALID["headers"],
            body_of(VALID),
            VALID["secrets"],
            now=VALID["now"],
            tolerance_seconds=bad,  # type: ignore[arg-type]
        )
