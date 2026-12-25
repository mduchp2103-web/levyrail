"""A call id the SDK keeps must be one the contract accepts (finding T11 of ops #2).

`POST /v1/verifications` takes `external.action_id` as `AsciiId` (`^[\\x21-\\x7E]{1,255}$`, no
space, packages/contracts/src/api/common.ts). An id the wrapper kept but the API refused would be
`NOT_CHECKED rejected` on every call of a framework whose ids hold a space."""

from __future__ import annotations

import re
import uuid

from levyrail.verify_after import _text as t

ASCII_ID = re.compile(r"[\x21-\x7E]{1,255}")


def test_every_id_the_wrapper_keeps_is_one_the_contract_accepts() -> None:
    for c in map(chr, range(0x20, 0x7F)):
        for candidate in (c, f"a{c}", f"{c}a", f"a{c}b"):
            kept = t.call_id_for(candidate) == candidate
            assert kept == (ASCII_ID.fullmatch(candidate) is not None), repr(candidate)
    for n in (0, 1, 255, 256):
        candidate = "x" * n
        assert (t.call_id_for(candidate) == candidate) == (
            ASCII_ID.fullmatch(candidate) is not None
        )


def test_an_id_with_a_space_gets_a_fresh_uuid_not_a_rejected_id() -> None:
    for bad in (" ", " a", "a ", "a b", "call_abc 123"):
        got = t.call_id_for(bad)
        assert got != bad
        assert str(uuid.UUID(got)) == got
