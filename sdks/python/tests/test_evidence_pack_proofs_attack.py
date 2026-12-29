"""verify_evidence_pack_proofs under attack: the anchor entries of a pack (ADR-023 §4.1 and §4.2,
ADR-034 §4.2). An entry is bound to its signature line and to the period's root file by every
field except `chains` and the optional `timestamp` (ADR-035 §3.4), which change as a chain
confirms. Any other field changed is never `included`: `malformed` for a field out of form or
labels that name no line, `period_mismatch` for another period, `not_included` for any other
well-formed value. A fraction is no integer, a boolean is no integer, a whole number written as
`3.0` is the integer 3 (as `JSON.parse` reads it). The trees of the cases that matter are built with
`hashlib` alone, so the hash of a leaf and of a node is checked against RFC 9162 and not against
this library's own. TEST KEYS and the shared vectors only. Reuses the builders of
test_verify_evidence_pack_proofs.py."""

from __future__ import annotations

import base64
import hashlib
import json
from typing import Any

import pytest

from test_verify_evidence_pack_proofs import (
    ACTION,
    ENTRY,
    GOOD,
    OTHER_ID,
    ROOT,
    SALT,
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
ZERO = "0" * 64


def results(entry: Any, root: bytes | None = ROOT, **kw: Any) -> list[str]:
    """The one result of a pack with one anchor entry; the pack itself must have been read."""
    v = run(action_pack(entries=[entry], root=root, **kw))
    assert v.pack.result == "valid"
    assert v.anchors is not None
    return [str(a.result) for a in v.anchors]


def got(raw: str | bytes, root: bytes = ROOT) -> list[str]:
    data = raw.encode() if isinstance(raw, str) else raw
    v = run(action_pack(raw=data, root=root))
    assert v.pack.result == "valid"
    assert v.anchors is not None
    return [str(a.result) for a in v.anchors]


def one(entry: Any, root: bytes = ROOT) -> str:
    (result,) = results(entry, root)
    return result


def h(tag: bytes, data: bytes) -> bytes:
    return hashlib.sha256(tag + data).digest()


def tree(
    size: int, index: int = 3, leaf_tag: bytes = b"\x00", node_tag: bytes = b"\x01"
) -> tuple[dict[str, Any], bytes]:
    """An entry for GOOD built with hashlib alone (RFC 9162), and its root."""
    leaves = [h(leaf_tag, bytes([i]) * 40) for i in range(size)]
    leaves[index] = h(leaf_tag, bytes.fromhex(SALT) + GOOD.encode())

    def walk(at: int, part: list[bytes]) -> tuple[bytes, list[bytes]]:
        if len(part) == 1:
            return part[0], []
        k = 1
        while k * 2 < len(part):
            k *= 2
        left, left_path = walk(at, part[:k])
        right, right_path = walk(at - k, part[k:])
        path = [*left_path, right] if at < k else [*right_path, left]
        return h(node_tag, left + right), path

    root, path = walk(index, leaves)
    entry = {**ENTRY, "tree_size": size, "leaf_index": index, "root": root.hex()}
    return {**entry, "path": [p.hex() for p in path]}, root


def test_the_original_entry_is_included() -> None:
    assert results(ENTRY) == ["included"]


OTHER_VALUES: list[Any] = [
    None,
    True,
    False,
    0,
    1,
    -1,
    2**63,
    3.5,
    "",
    "3",
    ZERO,
    [],
    {},
    [None],
    "null",
]
CASES = [
    (field, value)
    for field in BOUND
    for value in OTHER_VALUES
    if not (value == ENTRY[field] and type(value) is type(ENTRY[field]))  # not the original
]


@pytest.mark.parametrize(("field", "value"), CASES)
def test_a_bound_field_of_any_other_kind_or_value_has_its_one_result(
    field: str, value: Any
) -> None:
    """Out of form: malformed. In form and not the leaf's: not_included (a leaf index of 0 or 1,
    an all-zero salt or root)."""
    entry = {**ENTRY, field: value}
    well_formed = (field == "leaf_index" and type(value) is int and value in (0, 1)) or (
        field in ("salt", "root") and value == ZERO
    )
    assert results(entry) == ["not_included" if well_formed else "malformed"], (field, value)


def test_a_well_formed_label_or_period_that_is_not_the_lines_is_not_the_bound_leaf() -> None:
    """Labels that name no line are malformed (ADR-034 §4.2); another day is a period mismatch."""
    assert results({**ENTRY, "kid": "lr-202612-ffffffff"}) == ["malformed"]
    assert results({**ENTRY, "receipt_version": 2}) == ["malformed"]
    assert results({**ENTRY, "period": "2026-12-23"}) == ["period_mismatch"]


def test_a_boolean_is_not_the_integer_it_equals() -> None:
    # leaf 1 and leaf 0 of a tree of 16: `true` equals 1 in Python and is not an integer
    for index in (0, 1):
        entry, root = anchor_for(GOOD, index=index)
        assert results(entry, root) == ["included"]
        assert results({**entry, "leaf_index": bool(index)}, root) == ["malformed"]
    entry, root = anchor_for(GOOD)
    assert results({**entry, "receipt_version": True}, root) == ["malformed"]


def test_every_path_element_changed_swapped_dropped_or_added_has_its_one_result() -> None:
    path = ENTRY["path"]
    for i in range(len(path)):
        for repl in ("00" * 32, path[i][:-1] + ("0" if path[i][-1] != "0" else "1")):
            bad = list(path)
            bad[i] = repl
            assert results({**ENTRY, "path": bad}) == ["not_included"], (i, repl)
        upper = list(path)
        upper[i] = path[i].upper()
        assert results({**ENTRY, "path": upper}) == ["malformed"], i
        assert results({**ENTRY, "path": path[:i] + path[i + 1 :]}) == ["malformed"]
    assert results({**ENTRY, "path": [*path, "00" * 32]}) == ["malformed"]
    assert results({**ENTRY, "path": []}) == ["malformed"]
    assert results({**ENTRY, "path": list(reversed(path))}) == ["not_included"]
    assert results({**ENTRY, "path": [path[1], path[0], *path[2:]]}) == ["not_included"]


def test_every_hex_digit_of_the_salt_and_root_changed_is_not_included() -> None:
    for field in ("salt", "root"):
        value = ENTRY[field]
        for i in range(len(value)):
            digit = "0" if value[i] != "0" else "1"
            changed = value[:i] + digit + value[i + 1 :]
            assert results({**ENTRY, field: changed}) == ["not_included"], (field, i)
        assert results({**ENTRY, field: value.upper()}) == ["malformed"], field


@pytest.mark.parametrize("field", ["salt", "root", "path"])
def test_the_form_of_a_hex_string_is_exact(field: str) -> None:
    """A newline, a space, `0x`, a full-width digit or letter, upper case are not hex."""
    value = ENTRY[field][0] if field == "path" else ENTRY[field]
    i = next((i for i, c in enumerate(value) if c.isdigit()), 0)
    wide = chr(0xFF10 + int(value[i])) if value[i].isdigit() else "\uff41"  # full-width 0-9, a
    for bad in (
        value[:i] + wide + value[i + 1 :],
        value + "\n",
        " " + value,
        value + "\x00",
        "0x" + value[2:],
        value.upper(),
    ):
        changed = [bad, *ENTRY["path"][1:]] if field == "path" else bad
        assert results({**ENTRY, field: changed}) == ["malformed"], (field, bad)


@pytest.mark.parametrize("size", [0, 1, 2, 15, 17, 32, 2**31, 2**64])
def test_a_tree_size_other_than_the_trees_is_malformed(size: int) -> None:
    assert results({**ENTRY, "tree_size": size}) == ["malformed"]


def deep(levels: int) -> tuple[dict[str, Any], bytes]:
    """GOOD at index 3 of a tree of 2**levels leaves, the other subtrees made up (ADR-023 §4.1)."""
    node = h(b"\x00", bytes.fromhex(SALT) + GOOD.encode())
    path: list[bytes] = []
    for level in range(levels):
        sibling = h(b"\x02", bytes([level]))
        path.append(sibling)
        node = h(b"\x01", sibling + node) if (3 >> level) & 1 else h(b"\x01", node + sibling)
    entry = {**ENTRY, "tree_size": 2**levels, "leaf_index": 3, "root": node.hex()}
    return {**entry, "path": [p.hex() for p in path]}, node


@pytest.mark.parametrize(
    ("levels", "want"), [(3, "malformed"), (4, "included"), (20, "included"), (21, "malformed")]
)
def test_a_tree_of_two_to_the_twenty_leaves_is_the_largest(levels: int, want: str) -> None:
    """A tree has at least 16 leaves and at most 2^20 (ADR-023 §4.1), made of a synthetic path."""
    assert one(*deep(levels)) == want


@pytest.mark.parametrize("size", [2, 8, 15, 17, 24, 31])
def test_a_consistent_tree_of_a_size_no_batch_has_is_malformed(size: int) -> None:
    """The path fits the size and the root is the tree's: only the size itself is wrong."""
    assert one(*tree(size, 1)) == "malformed"


@pytest.mark.parametrize("size", [16, 32, 64])
def test_a_tree_built_without_the_library_is_included(size: int) -> None:
    for index in (0, 3, size // 2, size - 1):
        assert one(*tree(size, index)) == "included", (size, index)


@pytest.mark.parametrize(
    "tags", [(b"", b"\x01"), (b"\x01", b"\x01"), (b"\x00", b""), (b"\x00", b"\x00")]
)
def test_a_tree_with_a_missing_or_swapped_prefix_is_not_included(tags: tuple[bytes, bytes]) -> None:
    """RFC 9162's prefixes (0x00 leaf, 0x01 node) keep a leaf from passing as a node."""
    assert one(*tree(16, 3, *tags)) == "not_included"


@pytest.mark.parametrize("index", [-1, 16, 17, 19, -13, 2**32, 2**32 + 3, 2**53 + 3])
def test_a_leaf_index_outside_the_tree_is_malformed(index: int) -> None:
    assert results({**ENTRY, "leaf_index": index}) == ["malformed"]


def test_every_other_leaf_index_inside_the_tree_is_not_included() -> None:
    for index in range(16):
        want = "included" if index == 3 else "not_included"
        assert results({**ENTRY, "leaf_index": index}) == [want], index


@pytest.mark.parametrize(
    ("number", "want"),
    [
        ("3.0", "included"),
        ("30e-1", "included"),
        ("3.5", "malformed"),
        ('"3"', "malformed"),
        ('"\u0663"', "malformed"),
        ("-3", "malformed"),
        ("9007199254740995", "malformed"),
        ("1e400", "malformed"),
        ("9" * 5000, "malformed"),
    ],
)
def test_a_leaf_index_written_as_a_json_number_in_another_way(number: str, want: str) -> None:
    original = json.dumps([ENTRY])
    raw = original.replace('"leaf_index": 3', f'"leaf_index": {number}')
    assert raw != original
    assert got(raw) == [want]


@pytest.mark.parametrize("zero", ["-0", "-0.0", "0e5"])
def test_a_negative_or_exponent_zero_is_the_leaf_zero(zero: str) -> None:
    entry, root = tree(16, 0)
    original = json.dumps([entry])
    raw = original.replace('"leaf_index": 0', f'"leaf_index": {zero}')
    assert raw != original
    assert got(raw, root) == ["included"]


def test_chains_and_the_timestamp_are_the_fields_that_may_change() -> None:
    anchored = {
        "chain": "eip155:84532",
        "status": "anchored",
        "tx": "0x" + "ab" * 32,
        "block": "12",
        "block_time": "2026-12-25T00:00:00.000Z",
    }
    unknown = {**ENTRY["chains"][0], "status": "unknown"}
    assert one({**ENTRY, "chains": [anchored]}) == "included"
    assert one({**ENTRY, "chains": [unknown]}) == "included"
    solana = {**ENTRY["chains"][0], "chain": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"}
    assert one({**ENTRY, "chains": [ENTRY["chains"][0], solana]}) == "included"
    assert one({**ENTRY, "chains": []}) == "malformed"
    pending = {"status": "pending", "gen_time": None, "tsa": None, "token_sha256": None}
    stamped = {
        "status": "stamped",
        "gen_time": "2026-12-25T00:00:01.250Z",
        "tsa": "CN=Test TSA",
        "token_sha256": "ab" * 32,
    }
    assert one({**ENTRY, "timestamp": pending}) == "included"
    assert one({**ENTRY, "timestamp": stamped}) == "included"
    assert one({**ENTRY, "timestamp": None}) == "malformed"
    assert one({**ENTRY, "timestamp": {**stamped, "token_sha256": "AB" * 32}}) == "malformed"


def test_an_extra_or_a_missing_key_is_malformed() -> None:
    assert results({**ENTRY, "extra": 1}) == ["malformed"]
    for key in (*BOUND, "chains"):
        assert results({k: v for k, v in ENTRY.items() if k != key}) == ["malformed"], key


def test_the_same_entry_against_another_root_or_period() -> None:
    assert results(ENTRY, None) == ["no_root"]  # a period with no root file proves nothing
    for root in (ROOT[::-1], bytes(32), ROOT[:31] + bytes([ROOT[31] ^ 1]), b"", ROOT + b"\x00"):
        assert results(ENTRY, root) == ["root_mismatch"], root
    assert results({**ENTRY, "period": "2026-12-23"}) == ["period_mismatch"]
    assert results({**ENTRY, "period": "2026-02-30"}) == ["malformed"]


def tampered(jws: str) -> str:
    head, payload, signature = jws.split(".")
    raw = bytearray(base64.urlsafe_b64decode(signature + "=" * (-len(signature) % 4)))
    raw[0] ^= 1
    return ".".join((head, payload, base64.urlsafe_b64encode(bytes(raw)).rstrip(b"=").decode()))


def test_an_entry_proves_the_line_it_includes_and_no_other_line() -> None:
    both = run(action_pack(lines=[OTHER_LINE, GOOD], entries=[ENTRY], root=ROOT))
    assert [(a.result, a.signature_index) for a in both.anchors or []] == [("included", 1)]
    # the line it includes is not in the file (another kid: no line to name)
    gone = run(action_pack(lines=[OTHER_LINE], entries=[ENTRY], root=ROOT))
    assert [a.result for a in gone.anchors or []] == ["malformed"]
    # a line with the same labels and another signature is another leaf: not what the entry includes
    bad = tampered(GOOD)
    same_labels = run(action_pack(lines=[bad], entries=[ENTRY], root=ROOT))
    assert [a.result for a in same_labels.anchors or []] == ["not_included"]
    # an entry built for that line is included in the tree, and its signature does not hold
    entry, root = anchor_for(bad)
    for_bad = run(action_pack(lines=[bad], entries=[entry], root=root))
    assert [a.result for a in for_bad.anchors or []] == ["signature_not_valid"]
    # labels that match no line, with a line of the same kind present: malformed, never the first
    other_kid = {**ENTRY, "kid": "lr-202612-ffffffff"}
    nothing = run(action_pack(lines=[bad, GOOD], entries=[other_kid], root=ROOT))
    assert [a.result for a in nothing.anchors or []] == ["malformed"]


def test_a_pack_of_another_receipt_is_refused_before_any_proof() -> None:
    v = run(action_pack(entries=[ENTRY], root=ROOT, receipt_id=OTHER_ID))
    assert v.pack.result == "malformed"
    assert v.signatures is None and v.anchors is None


def test_hostile_json_in_the_anchor_file_is_malformed_and_never_raises() -> None:
    entry = json.dumps(ENTRY)
    for raw in (
        b"[" + entry.encode() + b",\xff]",
        b"\xef\xbb\xbf[" + entry.encode() + b"]",
        b"[" + entry.encode() + b"]" + b"\x00",
        b"[" + entry.encode() + b"][]",
        entry.encode(),
        b"null",
        b"{}",
        b"",
        f"[{entry}]".encode("utf-16"),
        f"[{entry}, NaN]".encode(),
        f"[{entry}, Infinity]".encode(),
        f"[{entry}, -Infinity]".encode(),
        f"[{entry}, {'[' * 9000}]".encode(),  # an unclosed run of brackets: bad syntax
        # 5000 closed levels: malformed whichever way the parser's depth limit is reported
        b"[" * 5000 + b"]" * 5000,
    ):
        assert got(raw) == ["malformed"], raw[:40]


def test_a_repeated_key_with_two_values_is_malformed() -> None:
    text = json.dumps([ENTRY])
    for old, new in (
        ('"leaf_index": 3', '"leaf_index": 4, "leaf_index": 3'),
        ('"leaf_index": 3', '"leaf_index": 3, "leaf\\u005findex": 3'),
    ):
        assert got(text.replace(old, new)) == ["malformed"]


def test_more_entries_than_a_receipt_may_carry_are_one_refusal() -> None:
    # ADR-034 §4.2: an anchor file holds at most 1000 entries (the cap of a receipt's `anchors[]`)
    over = run(action_pack(entries=[ENTRY] * 1001, root=ROOT))
    assert [a.result for a in over.anchors or []] == ["too_many"]
    at_cap = run(action_pack(entries=[ENTRY] * 1000, root=ROOT))
    assert [a.result for a in at_cap.anchors or []] == ["included"] * 1000


def test_a_copy_of_the_entry_names_the_same_line_each_time() -> None:
    v = run(action_pack(entries=[ENTRY, copy_of(ENTRY)], root=ROOT))
    assert [(a.result, a.signature_index) for a in v.anchors or []] == [("included", 0)] * 2


def copy_of(entry: dict[str, Any]) -> dict[str, Any]:
    copy: dict[str, Any] = json.loads(json.dumps(entry))
    return copy
