"""verify_evidence_pack, the pre-parse bound of `manifest.json` (ADR-034 §4.2; audit A13-4): a list
has one array and one object per entry besides its own, and its commas are three inside each entry,
one between entries and four in the object itself; no value of a list holds a comma. A list with
more commas than that is refused before a parser builds millions of scalars, as the TypeScript
verifier refuses it. TEST KEYS only; no key is made here."""

from __future__ import annotations

import json
from typing import Any

import pytest

from levyrail import canonical_bytes
from levyrail._evidence_pack import EVIDENCE_PACK_MANIFEST_V1, _manifest_of
from test_verify_evidence_pack import check, raw_zip

MAX_ENTRIES = 10_000
RECEIPT_ID = "0b6f3c1e-5d0a-4a52-9a5e-2b1f6c3d7e90"
LIMIT = 4 * (MAX_ENTRIES + 1)  # 40_004 commas
BIG = 1_000_000  # no real list is this long when it is parsed for its commas alone


@pytest.fixture
def parsed(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    """The length of every text the JSON parser is given while the test runs."""
    seen: list[int] = []
    real = json.loads

    def spy(s: Any, *a: Any, **kw: Any) -> Any:
        seen.append(len(s))
        return real(s, *a, **kw)

    monkeypatch.setattr(json, "loads", spy)
    return seen


def test_a_list_of_millions_of_scalars_is_refused_before_it_is_parsed(parsed: list[int]) -> None:
    # one array and one object, so the bracket and brace counts pass; 4 million scalars do not
    raw = b'{"audience":"private","files":[' + b'"ab",' * 4_000_000 + b'"ab"],"receipt_id":"x"}'
    assert len(raw) < 25 * 1024 * 1024
    assert check(raw_zip({"manifest.json": raw})).result == "malformed"
    assert not any(n > BIG for n in parsed)


def test_the_comma_bound_is_four_members_for_each_entry_and_four_for_the_list(
    parsed: list[int],
) -> None:
    def listing(commas: int) -> bytes:
        raw = b'{"files":[' + b",".join([b"1"] * (commas + 1)) + b"]}"
        assert raw.count(b",") == commas
        return raw

    # exactly the bound: the parser is reached (the list is malformed for other reasons)
    assert check(raw_zip({"manifest.json": listing(LIMIT)})).result == "malformed"
    assert parsed and parsed[-1] == len(listing(LIMIT))
    parsed.clear()
    # one comma more: refused without a parse
    assert check(raw_zip({"manifest.json": listing(LIMIT + 1)})).result == "malformed"
    assert parsed == []


def test_a_list_of_the_most_entries_there_may_be_is_under_the_bound(parsed: list[int]) -> None:
    entries = [
        {
            "path": f"evidence/c{i:05d}.json",
            "meaning": "evidence",
            "size": "1",
            "sha256": "0" * 64,
        }
        for i in range(MAX_ENTRIES)
    ]
    doc = {
        "schema": EVIDENCE_PACK_MANIFEST_V1,
        "receipt_kind": "action",
        "receipt_id": RECEIPT_ID,
        "audience": "private",
        "files": entries,
    }
    raw = canonical_bytes(doc)
    # three commas inside each entry, one between entries, four between the five members
    assert raw.count(b",") == 3 * MAX_ENTRIES + (MAX_ENTRIES - 1) + 4 < LIMIT
    check(raw_zip({"manifest.json": raw}))
    assert parsed and parsed[-1] == len(raw)  # read by the parser, not refused for its commas
    # and it is a manifest: the list is accepted whole, so the bound refuses no valid list
    assert _manifest_of(raw, "action", RECEIPT_ID) is not None
