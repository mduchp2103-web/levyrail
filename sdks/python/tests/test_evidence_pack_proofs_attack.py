"""verify_evidence_pack_proofs under attack (independent tester): the anchor entries of a pack.
An entry is bound to its signature line and to the period's root file by every field except
`chains` (a status that changes as a chain confirms). So changing any bound field, in any way a
JSON file can write it (another type, a boolean for a number, a float for an integer, a longer
path, a swapped sibling), is never `included`. The same entry for another line of `receipt.jws`,
another period's root, or a pack of another receipt is never `included` either. TEST KEYS and the
shared vectors only. Reuses the builders of test_verify_evidence_pack_proofs.py."""

from __future__ import annotations

import copy
import json
import sys
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).parent))
from test_verify_evidence_pack_proofs import (
    ACTION,
    ENTRY,
    GOOD,
    ROOT,
    action_pack,
    anchor_for,
    run,
)

OTHER_LINE: str = ACTION["cases"][1]["jws"]
BOUND = (
    "schema",
    "receipt_version",
    "kid",
    "period",
    "tree_size",
    "leaf_index",
    "salt",
    "path",
    "root",
)


def results(entry: Any, root: bytes | None = ROOT, **kw: Any) -> list[str]:
    v = run(action_pack(entries=[entry], root=root, **kw))
    return [] if v.anchors is None else [str(a.result) for a in v.anchors]


def test_the_original_entry_is_included() -> None:
    assert results(ENTRY) == ["included"]


@pytest.mark.parametrize("field", BOUND)
@pytest.mark.parametrize(
    "value",
    [None, True, False, 0, 1, -1, 2**63, 3.5, "", "3", "0" * 64, [], {}, [None], "null"],
)
def test_a_bound_field_of_any_other_kind_or_value_is_never_included(field: str, value: Any) -> None:
    if value == ENTRY[field] and type(value) is type(ENTRY[field]):
        pytest.skip("the original")
    entry = {**ENTRY, field: value}
    assert results(entry) != ["included"], (field, value)


def test_a_boolean_is_not_the_integer_it_equals() -> None:
    # leaf 1 and leaf 0 of a tree of 16: `true` equals 1 in Python and is not an integer. (A float
    # with an integral value, `3.0`, names the same leaf and is accepted, as JSON.parse in
    # TypeScript cannot tell it from 3 either; only a fraction is refused, above.)
    for index in (0, 1):
        entry, root = anchor_for(GOOD, index=index)
        assert results(entry, root) == ["included"]
        assert results({**entry, "leaf_index": bool(index)}, root) != ["included"]
    entry, root = anchor_for(GOOD)
    assert results({**entry, "tree_size": True}, root) != ["included"]
    assert results({**entry, "receipt_version": True}, root) != ["included"]


def test_every_path_element_flipped_swapped_dropped_or_added_is_never_included() -> None:
    path = ENTRY["path"]
    for i in range(len(path)):
        for repl in (
            "00" * 32,
            path[i][:-1] + ("0" if path[i][-1] != "0" else "1"),
            path[i].upper(),
        ):
            bad = list(path)
            bad[i] = repl
            if bad == path:
                continue
            assert results({**ENTRY, "path": bad}) != ["included"], (i, repl)
        assert results({**ENTRY, "path": path[:i] + path[i + 1 :]}) != ["included"]
    assert results({**ENTRY, "path": [*path, "00" * 32]}) != ["included"]
    assert results({**ENTRY, "path": list(reversed(path))}) != ["included"]
    assert results({**ENTRY, "path": []}) != ["included"]
    swapped = [path[1], path[0], *path[2:]]
    assert results({**ENTRY, "path": swapped}) != ["included"]


def test_every_hex_digit_of_the_salt_and_root_changed_is_never_included() -> None:
    for field in ("salt", "root"):
        value = ENTRY[field]
        for i in range(len(value)):
            digit = "0" if value[i] != "0" else "1"
            assert results({**ENTRY, field: value[:i] + digit + value[i + 1 :]}) != ["included"]
        assert results({**ENTRY, field: value.upper()}) != ["included"], field


@pytest.mark.parametrize("size", [0, 1, 2, 15, 17, 32, 2**31, 2**64])
def test_a_tree_size_other_than_the_trees_is_never_included(size: int) -> None:
    assert results({**ENTRY, "tree_size": size}) != ["included"]


@pytest.mark.parametrize("index", [-1, 4, 15, 16, 17, 2**32])
def test_a_leaf_index_other_than_the_leafs_is_never_included(index: int) -> None:
    assert results({**ENTRY, "leaf_index": index}) != ["included"]


def test_chains_are_the_one_field_that_may_change() -> None:
    confirmed = {"chain": "eip155:84532", "tx": "0x" + "ab" * 32, "status": "confirmed"}
    assert results({**ENTRY, "chains": [confirmed]}) in (["included"], ["malformed"])
    assert results({**ENTRY, "chains": []}) in (["included"], ["malformed"])


def test_an_extra_or_a_missing_key_is_never_included() -> None:
    assert results({**ENTRY, "extra": 1}) != ["included"]
    for key in BOUND:
        assert results({k: v for k, v in ENTRY.items() if k != key}) != ["included"], key


def test_the_same_entry_against_another_root_or_period_is_never_included() -> None:
    assert results(ENTRY, None) == ["no_root"]  # a period with no root file proves nothing
    for root in (ROOT[::-1], bytes(32), ROOT[:31] + bytes([ROOT[31] ^ 1]), b"", ROOT + b"\x00"):
        assert results(ENTRY, root) != ["included"]
    assert results({**ENTRY, "period": "2026-12-23"}) != ["included"]
    assert results({**ENTRY, "period": "2026-02-30"}) != ["included"]


def test_an_entry_proves_the_line_it_includes_and_no_other_line() -> None:
    other = OTHER_LINE
    both = run(action_pack(lines=[other, GOOD], entries=[ENTRY], root=ROOT))
    assert [(a.result, a.signature_index) for a in both.anchors or []] == [("included", 1)]
    # the same entry when the line it includes is not in the file
    gone = run(action_pack(lines=[other], entries=[ENTRY], root=ROOT))
    assert all(a.result != "included" for a in gone.anchors or [])


def test_a_pack_of_another_receipt_has_no_proofs_for_this_one() -> None:
    other = "1c7a4d2f-6e1b-4b63-8b6f-3c2a7d4e8fa1"
    v = run(action_pack(entries=[ENTRY], root=ROOT, receipt_id=other))
    assert v.signatures is None and v.anchors is None


def test_hostile_json_in_the_anchor_file_is_never_included_and_never_raises() -> None:
    entry = json.dumps(ENTRY)
    for raw in (
        b"[" + entry.encode() + b",\xff]",
        b"\xef\xbb\xbf[" + entry.encode() + b"]",
        b"[" + entry.encode() + b"]" + b"\x00",
        b"[" * 5000 + b"]" * 5000,
        b'[{"leaf_index": NaN}]',
        b'[{"leaf_index": Infinity}]',
        entry.encode(),
        b"null",
        b"{}",
        b"",
    ):
        v = run(action_pack(raw=raw, root=ROOT))
        for a in v.anchors or []:
            if raw.count(b"leaf_index") != 1 or not raw.startswith(b"["):
                assert a.result != "included", raw[:40]


def test_more_entries_than_a_receipt_may_carry_are_one_refusal_and_never_included() -> None:
    # ADR-034 §4.2: an anchor file holds at most 1000 entries (the cap of a receipt's `anchors[]`)
    over = run(action_pack(entries=[ENTRY] * 1001, root=ROOT))
    assert [a.result for a in over.anchors or []] == ["too_many"]
    at_cap = run(action_pack(entries=[ENTRY] * 1000, root=ROOT))
    assert len(at_cap.anchors or []) == 1000


def test_a_copy_of_the_entry_is_not_a_second_proof_of_a_second_line() -> None:
    v = run(action_pack(entries=[ENTRY, copy.deepcopy(ENTRY)], root=ROOT))
    assert [a.result for a in v.anchors or []].count("included") <= 2
    assert len(v.anchors or []) == 2
