"""verify_evidence_pack_proofs: what an anchor file may cost, and how it is read (review of #2204).
The labels of the pack's lines are read once, before any entry (an entry that names nothing costs a
lookup, not a decode of every line); two equal lines are one leaf; a file is read as JSON.parse
reads it; and the bounds of a file and of a whole pack are the TypeScript verifier's. TEST KEYS."""

from __future__ import annotations

import json
from typing import Any

import pytest

from levyrail import _evidence_pack_proofs as proofs
from test_verify_evidence_pack_proofs import (
    ENTRY,
    GOOD,
    ROOT,
    action_pack,
    make,
    run,
)

NAMES_NOTHING = {"schema": "levyrail.receipt_anchor.v1", "kid": "x", "receipt_version": 1}


def many_days(entries: list[Any], days: int) -> bytes:
    files = {"receipt.jws": (GOOD + "\n").encode()}
    meanings = {"receipt.jws": "receipt_signature"}
    for d in range(1, days + 1):
        name = f"anchors/2026-01-{d:02d}.json"
        files[name] = json.dumps(entries).encode()
        meanings[name] = "merkle_inclusion"
    return make(files, meanings)


def test_the_labels_of_the_lines_are_read_once_not_once_for_each_entry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[str] = []
    real = proofs._labels

    def counted(jws: str, *kind: Any) -> Any:
        calls.append(jws)
        return real(jws, *kind)

    monkeypatch.setattr(proofs, "_labels", counted)
    lines = [GOOD[:-4] + f"{i:04d}" for i in range(64)]
    v = run(action_pack(lines, entries=[NAMES_NOTHING] * 1000))
    assert [a.result for a in v.anchors] == ["malformed"] * 1000
    assert len(calls) <= 64


def test_many_files_of_entries_that_name_nothing_are_cheap() -> None:
    import time

    started = time.perf_counter()
    v = run(many_days([NAMES_NOTHING] * 200, 20))
    assert time.perf_counter() - started < 5
    got = [a.result for a in v.anchors]
    # 2000 entries of work for all the anchor files: ten whole files, then one `too_many` each
    assert got.count("malformed") == 2000 and got.count("too_many") == 10
    assert len(got) == 2010


def test_two_equal_lines_are_one_leaf_and_cost_one_try() -> None:
    # 64 identical lines, 100 good entries: each costs one try, none is `too_many`
    v = run(action_pack([GOOD] * 64, entries=[ENTRY] * 100, root=ROOT))
    assert [a.result for a in v.anchors] == ["included"] * 100
    assert {a.signature_index for a in v.anchors} == {0}  # the first of the equal lines


def test_the_tries_of_a_pack_are_counted_for_the_lines_an_entry_names() -> None:
    other_labels = {**ENTRY, "receipt_version": 7}
    lines = [GOOD[:-4] + f"{i:04d}" for i in range(64)]
    # an entry with labels no line has is never tried, however many lines there are
    v = run(action_pack(lines, entries=[other_labels] * 1000, root=ROOT))
    assert [a.result for a in v.anchors] == ["malformed"] * 1000


@pytest.mark.parametrize("bad", ["NaN", "Infinity", "-Infinity"])
def test_a_file_with_a_constant_json_does_not_have_is_malformed_as_a_whole(bad: str) -> None:
    raw = (json.dumps([ENTRY])[:-1] + f", {bad}]").encode()
    v = run(action_pack(raw=raw, root=ROOT))
    assert [(a.index, a.result) for a in v.anchors] == [(0, "malformed")]


def test_an_integer_too_long_to_be_one_spoils_its_entry_not_the_file() -> None:
    # json.dumps cannot write it (Python's own limit on digits): the text is built by hand
    zero = json.dumps({**ENTRY, "leaf_index": 0})
    spoiled = zero.replace('"leaf_index": 0', '"leaf_index": ' + "9" * 5000)
    raw = (json.dumps([ENTRY]).rstrip("]") + ", " + spoiled + "]").encode()
    v = run(action_pack(raw=raw, root=ROOT))
    assert [a.result for a in v.anchors] == ["included", "malformed"]


def test_a_file_over_the_byte_bound_or_the_node_bound_is_one_too_many() -> None:
    big = b"[" + b",".join([b"{}"] * 10_001) + b"]"
    v = run(action_pack(raw=big, root=ROOT))
    assert [(a.index, a.result) for a in v.anchors] == [(0, "too_many")]
    wide = b'["' + b"a" * (4 * 1024 * 1024) + b'"]'
    v = run(action_pack(raw=wide, root=ROOT))
    assert [(a.index, a.result) for a in v.anchors] == [(0, "too_many")]
    ok = b"[" + b",".join([b"{}"] * 1000) + b"]"
    assert [a.result for a in run(action_pack(raw=ok, root=ROOT)).anchors] == ["malformed"] * 1000


def test_the_entries_of_a_whole_pack_are_bounded() -> None:
    v = run(many_days([{}] * 1000, 6))
    got = [a.result for a in v.anchors]
    assert got.count("malformed") == 2000  # two whole files fit in the 2000 of work
    assert got.count("too_many") == 4  # a file that does not fit is one result, and so for the rest
    assert len(got) == 2004


def test_a_root_file_longer_than_the_root_does_not_match_it() -> None:
    v = run(action_pack(entries=[ENTRY], root=ROOT + b"\x00" * 1_000_000))
    assert [a.result for a in v.anchors] == ["root_mismatch"]
    v = run(action_pack(entries=[ENTRY], root=ROOT + b"\x00"))
    assert [a.result for a in v.anchors] == ["root_mismatch"]


def test_the_lines_of_all_jws_files_are_bounded_by_the_work_left() -> None:
    # each line is its own result up to 2000 of them (a bound of this library's, as the TypeScript
    # verifier's); past it the file is one malformed line, and its entries are `not_checked`
    def signatures(lines: int) -> list[str]:
        data = make({"receipt.jws": b"\n" * lines}, {"receipt.jws": "receipt_signature"})
        return [s.result for s in run(data).signatures]

    assert signatures(65) == ["malformed"] * 65  # the old limit of 64 lines is gone
    assert signatures(2000) == ["malformed"] * 2000
    assert signatures(2001) == ["malformed"]


def test_a_receipt_file_over_the_bytes_left_is_one_malformed_line() -> None:
    big = b"a" * (4 * 1024 * 1024 + 1)
    data = make({"receipt.jws": big}, {"receipt.jws": "receipt_signature"})
    assert [s.result for s in run(data).signatures] == ["malformed"]
    ok = b"\n" + b"a" * (4 * 1024 * 1024 - 1)  # the bytes fit; two lines
    data = make({"receipt.jws": ok}, {"receipt.jws": "receipt_signature"})
    assert [s.result for s in run(data).signatures] == ["malformed"] * 2
