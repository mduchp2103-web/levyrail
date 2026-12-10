"""``get_public_receipt`` (issue #666, spec 6.6), as packages/sdk-ts/test/public.test.ts: no
credential is ever sent, the id is checked first, a read is retried, the answer is the API's."""

from __future__ import annotations

from typing import Any

import pytest

from conftest import Fake, problem, reply
from levyrail import Client, LevyrailError, get_public_receipt, schemas

PUBLIC_ID = "AbCdEfGhIjKlMnOpQrSt_w"
RECEIPT = {
    "schema": "levyrail.public_receipt.v1",
    "action_id": "01900000-0000-7000-8000-000000000001",
    "type": "http.request",
    "snapshot": {"hash": "a" * 64},
    "target": {"host": "api.example.com"},
    "verification": {
        "checks": [{"check": "http_check", "result": "pass", "checked_at": "2026-12-10T08:00:00Z"}]
    },
    # a pending cost stays pending: never a known 0 (hard rule 7)
    "cost": {
        "currency": "USD",
        "lines": [{"kind": "action", "cost_status": "PENDING", "amount": {"state": "pending"}}],
        "total": {"state": "pending"},
    },
}


def read(fake: Fake, *replies: Any, **options: Any) -> Any:
    fake.script(*replies)
    slept: list[float] = []
    out = get_public_receipt(PUBLIC_ID, base_url=fake.url, sleep=slept.append, **options)
    return out, slept


def test_reads_the_receipt_as_the_api_gives_it_with_no_credential(fake: Fake) -> None:
    out, _ = read(fake, reply(200, RECEIPT, **{"Cache-Control": "no-store"}))
    assert out == RECEIPT
    [req] = fake.seen
    assert (req.method, req.path) == ("GET", f"/public/receipts/{PUBLIC_ID}")
    names = {h.lower() for h in req.headers}
    assert not names & {"authorization", "cookie", "idempotency-key"}


def test_a_client_never_goes_out_without_its_key() -> None:
    from levyrail._transport import NO_CREDENTIAL

    for key in (None, 1, "", NO_CREDENTIAL):
        with pytest.raises(ValueError, match="api_key"):
            Client(api_key=key)  # type: ignore[arg-type]


def test_an_id_that_is_not_published_is_the_apis_404_and_is_not_retried(fake: Fake) -> None:
    with pytest.raises(LevyrailError) as e:
        read(fake, problem(404, "not_found", False), reply(200, RECEIPT))
    assert (e.value.status, e.value.code, e.value.attempts) == (404, "not_found", 1)
    assert len(fake.seen) == 1


RATE_LIMITED = problem(429, "rate_limited", True)
assert isinstance(RATE_LIMITED, tuple)


@pytest.mark.parametrize(
    "first",
    [
        (429, RATE_LIMITED[1], {**RATE_LIMITED[2], "Retry-After": "2"}),
        problem(503, "service_unavailable", True),
        "drop",
    ],
)
def test_a_429_a_503_and_a_lost_answer_are_retried(fake: Fake, first: Any) -> None:
    out, slept = read(fake, first, reply(200, RECEIPT))
    assert out == RECEIPT
    assert len(fake.seen) == 2
    assert len(slept) == 1
    if first is not None and first[0] == 429:
        assert slept[0] >= 2_000


@pytest.mark.parametrize(
    "bad",
    [
        "01900000-0000-7000-8000-000000000001",
        "..",
        "a/b",
        PUBLIC_ID + "A",
        PUBLIC_ID[1:],
        "AbCdEfGhIjKlMnOpQrSt_B",
        "AbCdEfGhIjKlMnOpQrS?_w",
        "AbCdEfGhIjKlMnOpQrS%_w",
        "",
        None,
        42,
    ],
)
def test_a_bad_id_is_refused_before_any_request(fake: Fake, bad: object) -> None:
    with pytest.raises(ValueError, match="public_id"):
        get_public_receipt(bad, base_url=fake.url)  # type: ignore[arg-type]
    assert fake.seen == []


@pytest.mark.parametrize(
    "url", ["http://example.com", "https://user:pw@example.com", "ftp://example.com"]
)
def test_the_base_address_rules_of_the_client_hold(url: str) -> None:
    with pytest.raises(ValueError):
        get_public_receipt(PUBLIC_ID, base_url=url)


def test_the_public_receipt_type_is_generated_and_the_dashboards_publication_is_not() -> None:
    names = set(vars(schemas))
    assert "PublicReceiptV1" in names
    assert {"schema", "action_id", "type", "snapshot"} <= schemas.PublicReceiptV1.__required_keys__
    # publishing is the dashboard's (a session), never the SDK's
    for gone in ["PublicationRequest", "PublicationResponse", "MagicLinkRequest"]:
        assert gone not in names
