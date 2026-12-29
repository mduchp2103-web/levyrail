"""The anchor files of a pack list the entries of every JWS in it (ADR-023 §4.1 as amended,
ADR-034 §4.2): receipt, verification, confirmation. Each entry is checked by its own schema against
the JWS of the pack whose kind and labels it names; one that names no JWS in the pack is
`malformed`."""

from __future__ import annotations

import json
from typing import Any

from levyrail import verify_evidence_pack_proofs
from levyrail._anchor import inclusion_path, leaf_hash, tree_hash
from test_anchor_other_kinds import CHAIN, SALT
from test_verify_evidence_pack_confirmations import CID, CID2, jws
from test_verify_evidence_pack_proofs import (
    ACTION_ID,
    DAY,
    GOOD,
    KEYS,
    VGOOD,
    VID,
    make,
    part,
)

R_SCHEMA = "levyrail.receipt_anchor.v1"
V_SCHEMA = "levyrail.verification_anchor.v1"
C_SCHEMA = "levyrail.confirmation_anchor.v1"


def tree(
    members: list[tuple[str, dict[str, Any], str]], salt: str = SALT
) -> tuple[list[dict[str, Any]], bytes]:
    """One tree of 16 leaves holding each (jws, labels, schema), and an entry for each."""
    leaves = [leaf_hash(bytes([i]) * 40) for i in range(16)]
    for n, (j, _, _) in enumerate(members):
        leaves[3 + 4 * n] = leaf_hash(bytes.fromhex(salt) + j.encode("ascii"))
    root = tree_hash(leaves)
    entries = [
        {
            "schema": schema,
            **labels,
            "period": DAY,
            "tree_size": 16,
            "leaf_index": 3 + 4 * n,
            "salt": salt,
            "path": [h.hex() for h in inclusion_path(3 + 4 * n, leaves)],
            "root": root.hex(),
            "chains": [CHAIN],
        }
        for n, (_, labels, schema) in enumerate(members)
    ]
    return entries, root


def r_labels(j: str = GOOD) -> dict[str, Any]:
    return {"receipt_version": part(j, 1)["receipt_version"], "kid": part(j, 0)["kid"]}


def c_labels(j: str, cid: str = CID) -> dict[str, Any]:
    return {"confirmation_id": cid, "kid": part(j, 0)["kid"]}


def pack_of(
    entries: list[Any],
    root: bytes | None,
    *,
    kind: str = "action",
    confirmations: dict[str, str] | None = None,
    rechecks: dict[str, str] | None = None,
    receipt_line: str | None = None,
) -> bytes:
    receipt = receipt_line or (GOOD if kind == "action" else VGOOD)
    files = {
        "receipt.jws": (receipt + "\n").encode(),
        f"anchors/{DAY}.json": json.dumps(entries).encode(),
    }
    meanings = {"receipt.jws": "receipt_signature", f"anchors/{DAY}.json": "merkle_inclusion"}
    if root is not None:
        files[f"anchors/{DAY}.root"] = root
        meanings[f"anchors/{DAY}.root"] = "merkle_root"
    for cid, content in (confirmations or {}).items():
        files[f"confirmations/{cid}.jws"] = content.encode()
        meanings[f"confirmations/{cid}.jws"] = "confirmation"
    for rid, content in (rechecks or {}).items():
        files[f"rechecks/{rid}/receipt.jws"] = content.encode()
        meanings[f"rechecks/{rid}/receipt.jws"] = "recheck_receipt"
    return make(files, meanings, kind=kind, receipt_id=ACTION_ID if kind == "action" else VID)


def checks(data: bytes, kind: str = "action") -> list[tuple[str, str | None, int | None]]:
    v = verify_evidence_pack_proofs(
        data,
        KEYS,
        expected_kind=kind,  # type: ignore[arg-type]
        expected_receipt_id=ACTION_ID if kind == "action" else VID,
    )
    assert v.anchors is not None
    return [(a.result, a.confirmation_id, a.signature_index) for a in v.anchors]


def test_a_receipt_and_a_confirmation_entry_in_one_file_are_each_proven() -> None:
    c = jws()
    entries, root = tree([(GOOD, r_labels(), R_SCHEMA), (c, c_labels(c), C_SCHEMA)])
    data = pack_of(entries, root, confirmations={CID: c + "\n"})
    assert checks(data) == [("included", None, 0), ("included", CID, 0)]


def test_a_re_signed_confirmation_is_proven_on_the_line_the_entry_names() -> None:
    first, second = (
        jws(),
        jws(**{"as": "client", "channel": "email_link"}),
    )  # a second line: another signed payload
    entries, root = tree([(first, c_labels(first), C_SCHEMA), (second, c_labels(second), C_SCHEMA)])
    data = pack_of(entries, root, confirmations={CID: first + "\n" + second + "\n"})
    assert checks(data) == [("included", CID, 0), ("included", CID, 1)]


def test_an_entry_that_names_no_confirmation_of_the_pack_is_malformed() -> None:
    c = jws(CID2)
    entries, root = tree([(c, c_labels(c, CID2), C_SCHEMA)])
    assert checks(pack_of(entries, root)) == [("malformed", None, None)]  # no file for CID2
    assert checks(pack_of(entries, root, confirmations={CID: jws() + "\n"})) == [
        ("malformed", None, None)
    ]


def test_a_confirmation_entry_whose_labels_or_leaf_do_not_hold_is_named_so() -> None:
    c = jws()
    entries, root = tree([(c, {**c_labels(c), "kid": "lr-202612-00000000"}, C_SCHEMA)])
    assert checks(pack_of(entries, root, confirmations={CID: c + "\n"})) == [
        ("malformed", CID, None)  # the labels name no line of the file (§4.2)
    ]
    entries, root = tree([(c, c_labels(c), C_SCHEMA)])
    broken = [{**entries[0], "root": "00" * 32}]
    assert checks(pack_of(broken, root, confirmations={CID: c + "\n"})) == [
        ("not_included", CID, None)
    ]
    assert checks(pack_of(entries, bytes(32), confirmations={CID: c + "\n"})) == [
        ("root_mismatch", CID, None)
    ]
    assert checks(pack_of(entries, None, confirmations={CID: c + "\n"})) == [("no_root", CID, None)]


def test_a_confirmation_file_with_no_readable_line_has_nothing_to_prove() -> None:
    c = jws()
    entries, root = tree([(c, c_labels(c), C_SCHEMA)])
    got = checks(pack_of(entries, root, confirmations={CID: "junk-not-a-jws\n"}))
    assert got == [("malformed", CID, None)]


def test_a_verification_entry_names_no_jws_of_an_action_pack() -> None:
    entries, root = tree([(VGOOD, {"kid": part(VGOOD, 0)["kid"]}, V_SCHEMA)])
    assert checks(pack_of(entries, root)) == [("malformed", None, None)]


def test_a_verification_pack_has_its_anchors_checked_by_the_verification_schema() -> None:
    entries, root = tree([(VGOOD, {"kid": part(VGOOD, 0)["kid"]}, V_SCHEMA)])
    assert checks(pack_of(entries, root, kind="verification"), "verification") == [
        ("included", None, 0)
    ]
    wrong = [{**entries[0], "schema": R_SCHEMA, "receipt_version": 1}]
    assert checks(pack_of(wrong, root, kind="verification"), "verification") == [
        ("malformed", None, None)
    ]
    wrong_kid = [{**entries[0], "kid": "lr-202612-00000000"}]
    assert checks(pack_of(wrong_kid, root, kind="verification"), "verification") == [
        ("malformed", None, None)
    ]


def test_a_receipt_entry_names_no_jws_of_a_verification_pack() -> None:
    entries, root = tree([(VGOOD, {"receipt_version": 1, "kid": part(VGOOD, 0)["kid"]}, R_SCHEMA)])
    assert checks(pack_of(entries, root, kind="verification"), "verification") == [
        ("malformed", None, None)
    ]


def test_an_unknown_schema_is_malformed_and_an_entry_that_is_no_object_too() -> None:
    entries, root = tree([(GOOD, r_labels(), R_SCHEMA)])
    odd = [{**entries[0], "schema": "levyrail.something_else.v1"}, 7, None, "x"]
    assert [r for r, _, _ in checks(pack_of(odd, root))] == ["malformed"] * 4


def test_a_confirmation_file_with_no_readable_line_is_an_entry_naming_no_jws() -> None:
    c = jws()
    entries, root = tree([(c, c_labels(c), C_SCHEMA)])
    for content in ("", "\n", "\n\n", ("x\n" * 65)):
        got = checks(pack_of(entries, root, confirmations={CID: content}))
        assert got == [("malformed", CID, None)], repr(content[:10])


def test_a_verification_pack_whose_receipt_file_holds_an_action_jws_proves_no_anchor() -> None:
    entries, root = tree([(GOOD, {"kid": part(GOOD, 0)["kid"]}, V_SCHEMA)])
    data = pack_of(entries, root, kind="verification", receipt_line=GOOD)
    assert [c[0] for c in checks(data, "verification")] == ["malformed"]


def test_a_verification_entry_beside_a_recheck_receipt_is_not_checked_not_malformed() -> None:
    # ADR-034 §3.1/§4.2: a re-check's receipt is in the private pack and its anchor in anchors/;
    # this layer does not read re-check receipts, so it says so for that entry and never a pass
    entries, root = tree([(VGOOD, {"kid": part(VGOOD, 0)["kid"]}, V_SCHEMA)])
    data = pack_of(entries, root, rechecks={VID: VGOOD + "\n"})
    assert checks(data) == [("not_checked", None, None)]
    other, _ = tree([(VGOOD, {"kid": part(VGOOD, 0)["kid"]}, V_SCHEMA)])
    assert checks(pack_of(other, root)) == [("malformed", None, None)]  # no re-check: no JWS


def test_a_confirmation_anchor_is_included_only_for_a_line_whose_verdict_holds() -> None:
    c = jws()
    forged = c[:-4] + ("AAAA" if not c.endswith("AAAA") else "BBBB")  # same labels, bad signature
    entries, root = tree([(forged, c_labels(forged), C_SCHEMA)])
    got = checks(pack_of(entries, root, confirmations={CID: forged + "\n"}))
    assert got == [("signature_not_valid", CID, 0)]
    entries, root = tree([(c, c_labels(c), C_SCHEMA)])
    assert checks(pack_of(entries, root, confirmations={CID: c + "\n"})) == [("included", CID, 0)]


def test_a_verification_anchor_is_included_only_for_a_signature_that_holds() -> None:
    forged = VGOOD[:-4] + ("AAAA" if not VGOOD.endswith("AAAA") else "BBBB")
    entries, root = tree([(forged, {"kid": part(forged, 0)["kid"]}, V_SCHEMA)])
    data = pack_of(entries, root, kind="verification", receipt_line=forged)
    assert checks(data, "verification") == [("signature_not_valid", None, 0)]
