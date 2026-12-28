"""compare_receipt on a public connector page (finding F4-13): a page that shows `provider` or a
`verification.evidence_level` must show its `verification.status`, a shown level must be the
signed one, and every public page must show a check, so that a genuinely signed FAILED or
`observed` action cannot be shown as verified (ADR-018 §6, hard rule 6; ADR-037 §3). The
TypeScript twin is packages/sdk-ts/src/receipt/compare.ts. The inputs are built here, not read
from the shared vectors."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import pytest

from levyrail import Comparison, compare_receipt, verify_receipt

FIXTURES = (
    Path(__file__).resolve().parents[3] / "tests" / "contract" / "fixtures" / "signed-receipts"
)
CASES: list[dict[str, Any]] = json.loads((FIXTURES / "receipts.json").read_text("utf-8"))["cases"]
JWKS: dict[str, Any] = json.loads((FIXTURES / "jws.json").read_text("utf-8"))["jwks"]
VALID: dict[str, Any] = next(c for c in CASES if c["name"] == "valid")

CLOSED = "2026-12-16T14:00:00.000Z"
CHECKED = "2026-12-16T14:00:05.120Z"
PASS = [{"check": "page_read", "result": "pass", "checked_at": CHECKED}]


def _signed(execution: str, verification: str, level: str, result: str = "pass") -> dict[str, Any]:
    """The payload of a signed `notion.update_page` (a real payload, edited: compare_receipt
    reads its fields only, so it needs no new signature)."""
    p = verify_receipt(VALID["receipt"]["signatures"][0]["jws"], JWKS["main"]).payload
    assert p is not None
    p = copy.deepcopy(p)
    p["type"] = "notion.update_page"
    p.pop("target", None)
    p["execution"] = {"status": execution, "closed_at": CLOSED}
    p["verification"] = {
        "status": verification,
        "evidence_level": level,
        "checks": [{"check": "page_read", "result": result, "checked_at": CHECKED}],
    }
    return p


def _page(payload: dict[str, Any], **shown: Any) -> dict[str, Any]:
    """A public receipt as a third party shows it: only the keys given are there."""
    return {
        "schema": "levyrail.public_receipt.v1",
        "action_id": payload["action_id"],
        "type": payload["type"],
        "snapshot": {"hash": payload["snapshot"]["hash"]},
        **shown,
    }


FAILED = _signed("FAILED", "FAILED", "self_reported", "fail")
SUCCEEDED = _signed("SUCCEEDED", "VERIFIED", "verified")
OBSERVED = _signed("SUCCEEDED", "OBSERVED", "observed")


def test_a_signed_failed_shown_as_verified_without_a_status_is_a_mismatch() -> None:
    page = _page(
        FAILED, provider="notion", verification={"evidence_level": "verified", "checks": []}
    )
    assert compare_receipt(FAILED, page) == Comparison(
        "payload_mismatch",
        (
            "verification.status",
            "verification.evidence_level",
            "verification.checks",
        ),
    )


def test_a_signed_observed_shown_as_verified_with_the_statuses_present_is_a_mismatch() -> None:
    page = _page(
        OBSERVED,
        provider="notion",
        execution={"status": "SUCCEEDED", "closed_at": CLOSED},
        verification={
            "status": "VERIFIED",
            "evidence_level": "verified",
            "checks": [{"check": "page_read", "result": "pass", "checked_at": CHECKED}],
        },
    )
    assert compare_receipt(OBSERVED, page) == Comparison(
        "payload_mismatch", ("verification.status", "verification.evidence_level")
    )


def test_a_page_with_a_provider_must_show_its_verification_status() -> None:
    page = _page(SUCCEEDED, provider="notion", verification={"checks": PASS})
    assert compare_receipt(SUCCEEDED, page) == Comparison(
        "payload_mismatch", ("verification.status",)
    )


def test_a_page_with_an_evidence_level_must_show_its_verification_status() -> None:
    page = _page(SUCCEEDED, verification={"evidence_level": "verified", "checks": PASS})
    assert compare_receipt(SUCCEEDED, page) == Comparison(
        "payload_mismatch", ("verification.status",)
    )


def test_a_connector_page_shows_its_execution_only_once_the_action_finished() -> None:
    # honest, from before the action finished: no `execution`, and everything shown is as signed
    page = _page(
        SUCCEEDED,
        provider="notion",
        verification={"status": "VERIFIED", "evidence_level": "verified", "checks": PASS},
    )
    assert compare_receipt(SUCCEEDED, page) == Comparison("match")
    # a shown execution is compared, in the fixed-only mode too (unsigned_reason set: a final
    # execution status is one of the fields no later version can change)
    page["execution"] = {"status": "FAILED", "closed_at": CLOSED}
    expected = Comparison("payload_mismatch", ("execution.status",))
    assert compare_receipt(SUCCEEDED, page) == expected
    assert compare_receipt(SUCCEEDED, page, fixed_only=True) == expected


def test_a_faithful_connector_page_matches() -> None:
    page = _page(
        SUCCEEDED,
        provider="notion",
        execution={"status": "SUCCEEDED", "closed_at": CLOSED},
        verification={
            "status": "VERIFIED",
            "evidence_level": "verified",
            "checks": [{"check": "page_read", "result": "pass", "checked_at": CHECKED}],
        },
    )
    assert compare_receipt(SUCCEEDED, page) == Comparison("match")
    assert compare_receipt(SUCCEEDED, page, fixed_only=True) == Comparison("match")


@pytest.mark.parametrize("shown", ["observed", "self_reported", "verified ", None, 1])
def test_a_shown_level_other_than_the_signed_one_is_a_mismatch(shown: Any) -> None:
    page = _page(
        SUCCEEDED,
        execution={"status": "SUCCEEDED", "closed_at": CLOSED},
        verification={"status": "VERIFIED", "evidence_level": shown, "checks": PASS},
    )
    assert compare_receipt(SUCCEEDED, page) == Comparison(
        "payload_mismatch", ("verification.evidence_level",)
    )


def test_a_page_that_shows_no_provider_and_no_level_keeps_its_old_reading() -> None:
    # only a `cms.publish_post` page and a page that shows a status are read for it
    page = _page(SUCCEEDED, verification={"checks": PASS})
    assert compare_receipt(SUCCEEDED, page) == Comparison("match")


def test_a_signed_null_level_matches_a_shown_null_and_not_a_shown_verified() -> None:
    signed = _signed("SUCCEEDED", "OBSERVED", "observed")
    signed["verification"]["evidence_level"] = None
    shown = {"status": "OBSERVED", "checks": PASS}
    execution = {"status": "SUCCEEDED", "closed_at": CLOSED}
    page = _page(signed, execution=execution, verification={**shown, "evidence_level": None})
    assert compare_receipt(signed, page) == Comparison("match")
    page = _page(signed, execution=execution, verification={**shown, "evidence_level": "verified"})
    assert compare_receipt(signed, page) == Comparison(
        "payload_mismatch", ("verification.evidence_level",)
    )


def test_a_public_page_that_shows_no_check_is_a_mismatch_on_the_checks() -> None:
    # spec 6.6: a public receipt shows at least one passing check; an empty list names none
    page = _page(
        SUCCEEDED,
        provider="notion",
        execution={"status": "SUCCEEDED", "closed_at": CLOSED},
        verification={"status": "VERIFIED", "evidence_level": "verified", "checks": []},
    )
    assert compare_receipt(SUCCEEDED, page) == Comparison(
        "payload_mismatch", ("verification.checks",)
    )
    page["verification"]["checks"] = PASS
    assert compare_receipt(SUCCEEDED, page) == Comparison("match")


def test_a_public_page_that_shows_no_checks_at_all_is_a_mismatch_on_the_checks() -> None:
    # the server always shows `verification.checks`, at least one (spec 6.6)
    verification: dict[str, Any] = {"status": "VERIFIED", "evidence_level": "verified"}
    page = _page(
        SUCCEEDED,
        provider="notion",
        execution={"status": "SUCCEEDED", "closed_at": CLOSED},
        verification=verification,
    )
    assert compare_receipt(SUCCEEDED, page) == Comparison(
        "payload_mismatch", ("verification.checks",)
    )
    bare = {k: v for k, v in page.items() if k != "verification"}
    assert compare_receipt(SUCCEEDED, bare) == Comparison(
        "payload_mismatch", ("verification.status", "verification.checks")
    )


def _mixed_failed() -> dict[str, Any]:
    """Signed FAILED execution and verification, one passing and one failing check."""
    p = copy.deepcopy(FAILED)
    p["verification"]["checks"] = [
        {"check": "page_exists", "result": "pass", "checked_at": CHECKED},
        {"check": "title", "result": "fail", "checked_at": CHECKED},
    ]
    return p


def test_a_page_that_hides_every_status_of_a_signed_failed_is_a_mismatch() -> None:
    # R6PY-1: no provider, no level, no status, no execution, and only the passing check listed.
    # What decides whether a status must be shown is the signed one, not what the page shows.
    signed = _mixed_failed()
    page = _page(signed, verification={"checks": [signed["verification"]["checks"][0]]})
    assert compare_receipt(signed, page) == Comparison("payload_mismatch", ("verification.status",))
    assert compare_receipt(signed, page, fixed_only=True).fields == ()


def test_a_page_that_hides_the_status_of_a_signed_observed_is_a_mismatch() -> None:
    page = _page(OBSERVED, verification={"checks": PASS})
    assert compare_receipt(OBSERVED, page) == Comparison(
        "payload_mismatch", ("verification.status",)
    )


def test_a_page_that_hides_the_statuses_of_a_signed_success_still_matches() -> None:
    # a good signed status may be left out: leaving it out claims nothing
    page = _page(SUCCEEDED, verification={"checks": PASS})
    assert compare_receipt(SUCCEEDED, page) == Comparison("match", ())
