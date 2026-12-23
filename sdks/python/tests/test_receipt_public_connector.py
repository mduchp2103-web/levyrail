"""ADR-037 §3 and §6 test 1: the public page of an action verified by a connector read matches
its signed payload, so the SDK answers it as a match, never `payload_mismatch`. The page shows the
provider's own host and the execution status beside its close time: `compare_receipt` compares
both whenever they are shown."""

from typing import Any

from levyrail import compare_receipt, verify_receipt_signatures
from levyrail._receipt_verdict import Comparison, ReceiptVerdict

T = "2026-12-23T14:00:00.000Z"
CHECKS = [{"check": "connector_read", "result": "pass", "checked_at": T}]
PAYLOAD: dict[str, Any] = {
    "iss": "https://api.levyrail.com",
    "schema": "levyrail.signed_receipt.v1",
    "action_id": "01a2a37d-393d-7fd1-b564-da73982c6658",
    "receipt_version": 1,
    "type": "notion.update_page",
    "snapshot": {"hash": "a" * 64},
    "target": {"host": "api.notion.com"},
    "execution": {"status": "SUCCEEDED", "closed_at": T},
    "verification": {"status": "VERIFIED", "evidence_level": "verified", "checks": CHECKS},
}
PAGE: dict[str, Any] = {
    "schema": "levyrail.public_receipt.v1",
    "action_id": PAYLOAD["action_id"],
    "type": "notion.update_page",
    "provider": "notion",
    "snapshot": {"hash": "a" * 64},
    "target": {"host": "api.notion.com"},
    "execution": {"status": "SUCCEEDED", "closed_at": T},
    "verification": {"status": "VERIFIED", "evidence_level": "verified", "checks": CHECKS},
}


def test_a_connector_page_matches_its_signed_payload() -> None:
    assert compare_receipt(PAYLOAD, PAGE) == Comparison("match")


def test_it_would_mismatch_without_the_host_or_the_execution_status() -> None:
    no_target = {k: v for k, v in PAGE.items() if k != "target"}
    assert compare_receipt(PAYLOAD, no_target) == Comparison("payload_mismatch", ("target.host",))
    no_status = {**PAGE, "execution": {"closed_at": T}}
    assert compare_receipt(PAYLOAD, no_status) == Comparison(
        "payload_mismatch", ("execution.status",)
    )


def test_host_private_is_unsigned_never_an_older_version() -> None:
    shop = {
        **PAGE,
        "type": "shopify.refund_order",
        "provider": "shopify",
        "signatures": [],
        "unsigned_reason": "host_private",
    }
    assert verify_receipt_signatures(shop, {"keys": []}) == ReceiptVerdict(
        "unsigned", None, "host_private"
    )
