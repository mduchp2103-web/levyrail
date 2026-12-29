"""verify_evidence_pack_proofs, anchors of the three kinds (review of the layer): the labels of
every line of a pack are read once before any entry; two equal lines of a confirmation file are one
leaf; and an anchor proves the line it names, not the file (a confirmation file with a forged line
and a valid one). TEST KEYS only."""

from __future__ import annotations

import json
from typing import Any

import pytest

from levyrail import _evidence_pack_proofs as proofs
from test_verify_evidence_pack_anchor_kinds import (
    C_SCHEMA,
    R_SCHEMA,
    V_SCHEMA,
    c_labels,
    checks,
    pack_of,
    r_labels,
    tree,
)
from test_verify_evidence_pack_confirmations import CID, jws
from test_verify_evidence_pack_proofs import ACTION_ID, GOOD, KEYS, VGOOD, VID, make, part


def forge(line: str, n: int) -> str:
    """Same labels, another signature part: a distinct line, one leaf of its own."""
    return line[:-4] + f"{n:04d}"


def test_an_anchor_for_a_forged_line_is_not_made_good_by_a_valid_line_of_the_same_file() -> None:
    good = jws()
    bad = forge(good, 7)
    entries, root = tree([(bad, c_labels(bad), C_SCHEMA), (good, c_labels(good), C_SCHEMA)])
    data = pack_of(entries, root, confirmations={CID: bad + "\n" + good + "\n"})
    # the entries have the same labels, so each one is tried against both lines, and proves its own
    assert checks(data) == [("signature_not_valid", CID, 0), ("included", CID, 1)]


def test_the_labels_of_the_lines_of_a_confirmation_file_are_read_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[str] = []
    real = proofs._labels

    def counted(line: str, *kind: Any) -> Any:
        calls.append(line)
        return real(line, *kind)

    monkeypatch.setattr(proofs, "_labels", counted)
    good = jws()
    lines = [forge(good, n) for n in range(60)]
    names_nothing = {**c_labels(good), "kid": "somebody-else"}
    entries, root = tree([(good, c_labels(good), C_SCHEMA)])
    entries = [{**entries[0], **names_nothing}] * 1000
    data = pack_of(entries, root, confirmations={CID: "".join(x + "\n" for x in lines)})
    assert {r for r, _, _ in checks(data)} == {"malformed"}
    assert len(calls) <= 61  # the receipt line and the 60 lines of the file, once each


def test_two_equal_lines_of_a_confirmation_file_are_one_leaf() -> None:
    c = jws()
    entries, root = tree([(c, c_labels(c), C_SCHEMA)])
    data = pack_of(entries * 100, root, confirmations={CID: (c + "\n") * 64})
    assert checks(data) == [("included", CID, 0)] * 100


def v_labels(j: str = VGOOD) -> dict[str, Any]:
    return {"kid": part(j, 0)["kid"]}


def test_a_verification_entry_that_proves_none_of_the_lines_beside_a_recheck_is_not_checked() -> (
    None
):
    # ADR-034 §4.2, in a pack of either kind: a re-check is a verification signed by the same key,
    # so its entry carries the same `kid`; the verifier did not read it, and says so, never a pass
    recheck = forge(VGOOD, 5)
    entries, root = tree([(VGOOD, v_labels(), V_SCHEMA), (recheck, v_labels(recheck), V_SCHEMA)])
    garbled = {**entries[1], "tree_size": 3}
    both = [entries[0], entries[1], garbled]
    data = pack_of(both, root, kind="verification", rechecks={VID: recheck + "\n"})
    assert checks(data, "verification") == [
        ("included", None, 0),
        ("not_checked", None, None),
        ("malformed", None, None),
    ]
    # an action pack: the entries of its own receipt are a receipt's; a verification's is unread
    only = tree([(recheck, v_labels(recheck), V_SCHEMA)])
    data = pack_of(*only, rechecks={VID: recheck + "\n"})
    assert checks(data) == [("not_checked", None, None)]


def test_a_recheck_folder_with_no_jws_leaves_nothing_unread() -> None:
    entries, root = tree([(VGOOD, v_labels(), V_SCHEMA)])
    files = {
        "receipt.jws": (GOOD + "\n").encode(),
        "anchors/2026-12-24.json": json.dumps(entries).encode(),
        "anchors/2026-12-24.root": root,
        f"rechecks/{VID}/receipt.json": b"{}",
    }
    meanings = {
        "receipt.jws": "receipt_signature",
        "anchors/2026-12-24.json": "merkle_inclusion",
        "anchors/2026-12-24.root": "merkle_root",
        f"rechecks/{VID}/receipt.json": "recheck_receipt",
    }
    assert checks(make(files, meanings)) == [("malformed", None, None)]


def test_a_jws_file_over_a_bound_is_one_bad_line_and_its_entries_are_not_checked() -> None:
    c = jws()
    entries, root = tree([(GOOD, r_labels(), R_SCHEMA), (c, c_labels(c), C_SCHEMA)])
    over = "\n" * 2000  # one line more than the work left (the receipt's line takes one)
    data = pack_of(entries, root, confirmations={CID: over})
    assert checks(data) == [("included", None, 0), ("not_checked", CID, None)]
    # the receipt's own file over the bytes left: one malformed line, and a well-formed entry that
    # may belong to it is not checked; one that names no line of another kind stays malformed
    data = pack_of(entries, root, receipt_line="a" * (4 * 1024 * 1024 + 1))
    assert [r for r, _, _ in checks(data)] == ["not_checked", "malformed"]


def padded(typ: str, target: int, **payload: Any) -> str:
    """A compact JWS of exactly `target` characters, with the `typ` and a `kid` (the signature is
    not checked by the anchor proof)."""
    import base64

    def b64(x: dict[str, Any]) -> str:
        return base64.urlsafe_b64encode(json.dumps(x).encode()).decode().rstrip("=")

    for m in range(4):  # the header and the payload each grow in steps, so try a few paddings
        header = b64({"alg": "EdDSA", "typ": typ, "kid": "lr-202612-1a61e8bc", "p": "x" * m})
        for n in range(target):
            body = b64({**payload, "pad": "x" * n})
            if len(header) + len(body) + 2 + 86 == target:
                return f"{header}.{body}.{'A' * 86}"
            if len(header) + len(body) + 2 + 86 > target:
                break
    raise AssertionError("no such length")  # pragma: no cover


def test_the_longest_jws_of_each_kind_is_what_the_typescript_verifier_allows() -> None:
    from levyrail import verify_anchor_proof

    kid = {"kid": "lr-202612-1a61e8bc"}
    cases: list[tuple[str, str, int, dict[str, Any], str]] = [
        ("levyrail-receipt+jws", "receipt", 22029, {"receipt_version": 1}, R_SCHEMA),
        ("levyrail-verification+jws", "verification", 22036, {}, V_SCHEMA),
        ("levyrail-confirmation+jws", "confirmation", 22036, {"confirmation_id": CID}, C_SCHEMA),
    ]
    for typ, kind, longest, payload, schema in cases:
        labels: dict[str, Any] = {
            **dict(kid),
            **({"receipt_version": 1} if kind == "receipt" else {}),
        }
        if kind == "confirmation":
            labels["confirmation_id"] = CID
        for length, result in ((longest, "included"), (longest + 1, "malformed")):
            j = padded(typ, length, **payload)
            entries, _ = tree([(j, labels, schema)])
            assert verify_anchor_proof(j, entries[0], kind=kind).result == result, (kind, length)  # type: ignore[arg-type]


def test_the_kind_of_a_jws_is_checked_before_its_root() -> None:
    from levyrail import verify_anchor_proof

    # an action receipt where a verification is expected (a verification pack whose receipt.jws is
    # an action's): `malformed`, whether or not the entry's root is the tree's
    entries, _ = tree([(GOOD, v_labels(GOOD), V_SCHEMA)])
    wrong_root = {**entries[0], "root": "00" * 32}
    assert verify_anchor_proof(GOOD, entries[0], kind="verification").result == "malformed"
    assert verify_anchor_proof(GOOD, wrong_root, kind="verification").result == "malformed"
    # and for the right kind, a root that is not the tree's is `not_included`
    right, _ = tree([(VGOOD, v_labels(), V_SCHEMA)])
    off = {**right[0], "root": "00" * 32}
    assert verify_anchor_proof(VGOOD, off, kind="verification").result == "not_included"


def anchor_file_pack(files: dict[str, bytes]) -> bytes:
    allfiles = {"receipt.jws": (GOOD + "\n").encode(), **files}
    meanings = {"receipt.jws": "receipt_signature"} | {
        n: "merkle_inclusion" for n in files if n.endswith(".json")
    }
    return make(allfiles, meanings)


def test_a_repeated_key_does_not_come_before_a_bound() -> None:
    twice = b'{"a": 1, "a": 2}'
    over = b"[" + b",".join([b"{}"] * 1001 + [twice]) + b"]"
    got = checks_of(anchor_file_pack({"anchors/2026-01-01.json": over}))
    assert got == ["too_many"]  # a file over a bound is one `too_many` entry
    fits = b"[" + b",".join([b"{}", twice]) + b"]"
    assert checks_of(anchor_file_pack({"anchors/2026-01-01.json": fits})) == ["malformed"]


def checks_of(data: bytes) -> list[str]:
    from levyrail import verify_evidence_pack_proofs

    v = verify_evidence_pack_proofs(
        data, KEYS, expected_kind="action", expected_receipt_id=ACTION_ID
    )
    assert v.anchors is not None
    return [a.result for a in v.anchors]


def test_the_bytes_of_all_the_anchor_files_of_a_pack_are_one_bound() -> None:
    half = b'["' + b"a" * (2_500_000) + b'"]'  # one entry that is not one; 2.5 MB each
    files = {f"anchors/2026-01-0{d}.json": half for d in (1, 2)}
    assert checks_of(anchor_file_pack(files)) == ["malformed", "too_many"]


def test_the_bytes_of_all_the_jws_files_of_a_pack_are_one_bound() -> None:
    c = jws()
    entries, root = tree([(c, c_labels(c), C_SCHEMA)])
    long_line = (
        "a" * 3_000_000
    )  # the receipt's file takes 3 MB of the 4 MiB, the confirmation's 2 MB
    data = pack_of(entries, root, receipt_line=long_line, confirmations={CID: "a" * 2_000_000})
    assert checks(data) == [("not_checked", CID, None)]
    data = pack_of(entries, root, receipt_line=long_line, confirmations={CID: "a" * 900_000})
    assert checks(data) == [("malformed", CID, None)]  # fits: read, and names no line


def test_a_recheck_makes_unread_only_a_verification_entry_that_proves_none() -> None:
    other_version = [{**tree([(GOOD, r_labels(), R_SCHEMA)])[0][0], "receipt_version": 9}]
    recheck = forge(VGOOD, 5)
    _, root = tree([(GOOD, r_labels(), R_SCHEMA)])
    data = pack_of(other_version, root, rechecks={VID: recheck + "\n"})
    assert checks(data) == [("malformed", None, None)]  # a receipt's labels name no line
    c = jws()
    unknown = [tree([(c, c_labels(c), C_SCHEMA)])[0][0]]
    data = pack_of(unknown, root, rechecks={VID: recheck + "\n"})
    assert checks(data) == [("malformed", None, None)]  # a confirmation with no file
