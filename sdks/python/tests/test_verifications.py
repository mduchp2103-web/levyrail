"""ADR-032 section 5 and ADR-033 section 2.1: ``verify`` and ``get_verification``, and the same two
calls as the port the verify-after core takes. Both forms send the same method, path and key."""

from __future__ import annotations

from conftest import ID, KEY, Fake, reply
from levyrail import Client


def test_both_names_send_the_same_calls(fake: Fake) -> None:
    fake.default = reply(201, {})
    c = Client(api_key=KEY, base_url=fake.url, new_idempotency_key=lambda: "made-by-sdk")
    c.verify({})  # type: ignore[typeddict-item]
    c.verifications.create({}, idempotency_key="mine")  # type: ignore[typeddict-item]
    c.get_verification(ID)
    c.verifications.get(ID)
    marks = [f"{s.method} {s.path} {s.headers.get('Idempotency-Key', '-')}" for s in fake.seen]
    assert marks == [
        'POST /v1/verifications "made-by-sdk"',
        'POST /v1/verifications "mine"',
        f"GET /v1/verifications/{ID} -",
        f"GET /v1/verifications/{ID} -",
    ]
