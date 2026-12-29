"""verify_evidence_pack_proofs (ADR-034 §4.2, §4.4), second layer: what the pack's own proofs say,
each with its own verifier and its own result, whatever the pack's: the signatures of `receipt.jws`
and the anchor entries of `anchors/<period>.json` against `anchors/<period>.root`. TEST KEYS and
the shared vectors only. The pack's list is checked first (`verify_evidence_pack`)."""

from __future__ import annotations

import base64
import json
from pathlib import Path
from typing import Any

import pytest

from levyrail import (
    LEVYRAIL_ISSUER,
    inclusion_path,
    leaf_hash,
    tree_hash,
    verify_evidence_pack_proofs,
)
from test_verify_evidence_pack import TRUSTED, entry, key_pair, pack, payload_for

FIXTURES = Path(__file__).resolve().parents[3] / "tests" / "contract" / "fixtures"
ACTION: dict[str, Any] = json.loads((FIXTURES / "signed-receipts" / "jws.json").read_text("utf-8"))
VERIFICATION: dict[str, Any] = json.loads(
    (FIXTURES / "verification-receipts" / "jws.json").read_text("utf-8")
)
GOOD: str = ACTION["cases"][0]["jws"]
VGOOD: str = VERIFICATION["cases"][0]["jws"]
VID: str = VERIFICATION["cases"][0]["expected_verification_id"]
KEYS = {
    "issuer": LEVYRAIL_ISSUER,
    "keys": [
        *ACTION["jwks"]["main"]["keys"],  # the verification vectors are signed by the same keys
        *TRUSTED["keys"],
    ],
}
DAY = "2026-12-24"
SALT = "ab" * 32
OTHER_ID = "1c7a4d2f-6e1b-4b63-8b6f-3c2a7d4e8fa1"
CHAIN = {
    "chain": "eip155:84532",
    "tx": None,
    "status": "pending",
    "block": None,
    "block_time": None,
}


def part(jws: str, i: int) -> Any:
    s = jws.split(".")[i]
    return json.loads(base64.urlsafe_b64decode(s + "=" * (-len(s) % 4)))


ACTION_ID: str = part(GOOD, 1)["action_id"]


def anchor_for(jws: str, index: int = 3, salt: str = SALT) -> tuple[dict[str, Any], bytes]:
    """An anchor entry (ADR-023 §4.1) for `jws` in a tree of 16 leaves, and the tree's root."""
    leaves = [leaf_hash(bytes([i]) * 40) for i in range(16)]
    leaves[index] = leaf_hash(bytes.fromhex(salt) + jws.encode("ascii"))
    root = tree_hash(leaves)
    return {
        "schema": "levyrail.receipt_anchor.v1",
        "receipt_version": part(jws, 1)["receipt_version"],
        "kid": part(jws, 0)["kid"],
        "period": DAY,
        "tree_size": 16,
        "leaf_index": index,
        "salt": salt,
        "path": [h.hex() for h in inclusion_path(index, leaves)],
        "root": root.hex(),
        "chains": [CHAIN],
    }, root


ENTRY, ROOT = anchor_for(GOOD)


def make(
    files: dict[str, bytes],
    meanings: dict[str, str],
    *,
    kind: str = "action",
    receipt_id: str = ACTION_ID,
    signed: bool = True,
    **more: Any,
) -> bytes:
    listing = sorted((entry(p, c, meanings[p]) for p, c in files.items()), key=lambda e: e["path"])
    over = {"receipt_kind": kind, "receipt_id": receipt_id}
    return pack(
        files=files,
        listing=listing,
        manifest_over=over,
        payload=payload_for(listing, **over),
        jws="" if signed else None,
        **more,
    )


def action_pack(
    lines: list[str] | None = None,
    *,
    entries: list[Any] | None = None,
    raw: bytes | None = None,
    root: bytes | None = None,
    receipt_id: str = ACTION_ID,
    **more: Any,
) -> bytes:
    lines = [GOOD] if lines is None else lines
    files = {"receipt.jws": "".join(f"{line}\n" for line in lines).encode()}
    meanings = {"receipt.jws": "receipt_signature"}
    body = raw if raw is not None else None if entries is None else json.dumps(entries).encode()
    if body is not None:
        files[f"anchors/{DAY}.json"] = body
        meanings[f"anchors/{DAY}.json"] = "merkle_inclusion"
    if root is not None:
        files[f"anchors/{DAY}.root"] = root
        meanings[f"anchors/{DAY}.root"] = "merkle_root"
    return make(files, meanings, receipt_id=receipt_id, **more)


def run(data: bytes, **over: Any) -> Any:
    args: dict[str, Any] = {"expected_kind": "action", "expected_receipt_id": ACTION_ID}
    return verify_evidence_pack_proofs(data, KEYS, **{**args, **over})


def anchor_result(**kw: Any) -> str:
    return str(run(action_pack(**kw)).anchors[0].result)


def test_a_pack_with_a_signed_receipt_and_its_anchor_is_proven() -> None:
    v = run(action_pack(entries=[ENTRY], root=ROOT))
    assert v.pack.result == "valid"
    assert [s.result for s in v.signatures] == ["valid"]
    assert [(a.period, a.index, a.result, a.signature_index) for a in v.anchors] == [
        (DAY, 0, "included", 0)
    ]


def test_each_signature_line_has_its_own_result() -> None:
    tampered = GOOD[:-4] + ("AAAA" if not GOOD.endswith("AAAA") else "BBBB")
    v = run(action_pack([GOOD, "x.y.z", tampered], entries=[ENTRY], root=ROOT))
    assert [s.result for s in v.signatures] == ["valid", "malformed", "invalid_signature"]
    assert (
        v.anchors is not None and v.anchors[0].signature_index == 0
    )  # a later line does not change which one it proves


def test_the_anchor_proves_the_line_it_includes_not_the_first_line() -> None:
    v = run(action_pack(["x.y.z", GOOD], entries=[ENTRY], root=ROOT))
    assert v.anchors[0].result == "included" and v.anchors[0].signature_index == 1


def test_a_signature_for_another_action_is_malformed_not_valid() -> None:
    data = action_pack(receipt_id=OTHER_ID)
    v = run(data, expected_receipt_id=OTHER_ID)
    assert v.pack.result == "valid"
    assert [s.result for s in v.signatures] == ["malformed"]


def test_an_unsigned_pack_still_has_its_proofs_checked() -> None:
    v = run(action_pack(entries=[ENTRY], root=ROOT, signed=False))
    assert v.pack.result == "unsigned"
    assert [s.result for s in v.signatures] == ["valid"]
    assert v.anchors[0].result == "included"


def test_a_retired_key_of_the_pack_is_still_read() -> None:
    retired = {
        **KEYS,
        "keys": [
            k
            if k["kid"] != "lr-202612-0a1b2c3d"
            else {**k, "status": "retired", "retired_at": "2026-12-01T00:00:00.000Z"}
            for k in KEYS["keys"]
        ],
    }
    v = verify_evidence_pack_proofs(
        action_pack(), retired, expected_kind="action", expected_receipt_id=ACTION_ID
    )
    assert v.pack.result == "valid_key_retired" and v.signatures is not None


@pytest.mark.parametrize("how", ["not_a_zip", "extra_file", "foreign_receipt", "bad_signature"])
def test_proofs_are_read_only_from_a_pack_whose_list_holds(how: str) -> None:
    data = {
        "not_a_zip": b"nope",
        "extra_file": action_pack(extra={"extra.txt": b"x"}),
        "foreign_receipt": action_pack(receipt_id=OTHER_ID),
        "bad_signature": action_pack(key=key_pair(9)),
    }[how]
    v = run(data)
    assert v.pack.result in {"malformed", "file_mismatch", "invalid_signature"}
    assert v.signatures is None and v.anchors is None


def test_an_anchor_that_does_not_hold_is_named_in_the_one_way_it_fails() -> None:
    def with_(**changes: Any) -> dict[str, Any]:
        return {**ENTRY, **changes}

    bad_path = ["0" * 64, *ENTRY["path"][1:]]
    assert anchor_result(entries=[with_(path=bad_path)], root=ROOT) == "not_included"
    assert anchor_result(entries=[with_(salt="cd" * 32)], root=ROOT) == "not_included"
    # an entry whose labels name no signature of the pack names no JWS in it (§4.2): malformed
    assert anchor_result(entries=[with_(kid="lr-202612-00000000")], root=ROOT) == "malformed"
    assert anchor_result(entries=[with_(receipt_version=7)], root=ROOT) == "malformed"
    assert anchor_result(entries=[with_(extra=1)], root=ROOT) == "malformed"
    assert anchor_result(entries=[with_(period="2026-12-23")], root=ROOT) == "period_mismatch"
    assert anchor_result(entries=[ENTRY], root=bytes(32)) == "root_mismatch"
    assert anchor_result(entries=[ENTRY], root=None) == "no_root"


def test_an_entry_is_matched_to_a_line_by_its_labels_and_proves_that_line_only() -> None:
    other = GOOD[:-4] + (
        "AAAA" if not GOOD.endswith("AAAA") else "BBBB"
    )  # same labels, other bytes
    entry = {**ENTRY, "kid": "lr-202612-00000000"}
    assert anchor_result(lines=[other, GOOD], entries=[entry], root=ROOT) == "malformed"
    # the entry's labels match both lines: the leaf is the GOOD one, so the other is not included
    v = run(action_pack(lines=[other, GOOD], entries=[ENTRY], root=ROOT))
    assert (v.anchors[0].result, v.anchors[0].signature_index) == ("included", 1)


@pytest.mark.parametrize("root", [ROOT[:-1], ROOT + b"\n", b""])
def test_a_root_file_that_is_not_the_32_bytes_is_a_root_mismatch(root: bytes) -> None:
    assert anchor_result(entries=[ENTRY], root=root) == "root_mismatch"


@pytest.mark.parametrize(
    "raw",
    [b"", b"{}", b"[1]", b'{"a":1}', b"[" * 100, b'[{"a":1,"a":2}]', b"\xff", b"null"],
)
def test_an_anchor_file_that_is_not_a_list_of_entries_is_one_malformed(raw: bytes) -> None:
    results = [a.result for a in run(action_pack(raw=raw, root=ROOT)).anchors]
    assert results == ["malformed"]


def test_an_empty_list_of_entries_is_no_checks() -> None:
    assert run(action_pack(raw=b"[]", root=ROOT)).anchors == []


def test_too_many_entries_in_one_file_is_its_own_result_not_a_tamper() -> None:
    # ADR-034 §4.2 (amended): more than 1000 entries, the cap of a receipt's `anchors[]`
    v = run(action_pack(entries=[ENTRY] * 1001, root=ROOT))
    assert [a.result for a in v.anchors] == ["too_many"]
    ok = run(action_pack(entries=[ENTRY] * 1000, root=ROOT)).anchors
    assert [a.result for a in ok] == ["included"] * 1000


def test_the_entries_of_other_kinds_are_read_by_their_own_schema_never_with_the_receipts_keys() -> (
    None
):
    # ADR-023 §4.1 (amended): a pack lists the entries of every JWS in it, in one file per period
    other = {**ENTRY, "schema": "levyrail.confirmation_anchor.v1"}
    other_v = {**ENTRY, "schema": "levyrail.verification_anchor.v1"}
    v = run(action_pack(entries=[ENTRY, other, other_v], root=ROOT))
    # the two carry a receipt's keys, so they are not entries of their own schema
    assert [a.result for a in v.anchors] == ["included", "malformed", "malformed"]
    unknown = {**ENTRY, "schema": "levyrail.something_else.v1"}
    assert anchor_result(entries=[unknown], root=ROOT) == "malformed"


def test_the_work_of_all_the_anchor_files_of_a_pack_is_bounded() -> None:
    import time

    # entries that do not hold are tried against every line that has their labels: 64 lines (each
    # one's own signature part, so 64 leaves, not one), 64 entries a file
    broken = {**ENTRY, "root": "00" * 32}
    lines = [GOOD[:-4] + f"{i:04d}" for i in range(64)]
    files = {"receipt.jws": "".join(f"{x}\n" for x in lines).encode()}
    meanings = {"receipt.jws": "receipt_signature"}
    for d in range(1, 31):
        day = f"2026-01-{d:02d}"
        files[f"anchors/{day}.json"] = json.dumps([broken] * 64).encode()
        meanings[f"anchors/{day}.json"] = "merkle_inclusion"
    started = time.perf_counter()
    v = run(make(files, meanings))
    assert time.perf_counter() - started < 5
    got = [a.result for a in v.anchors]
    assert got.count("not_included") == 31  # 2000 tries: 31 entries of 64 lines, then none left
    assert got.count("too_many") == len(got) - 31
    assert len(got) == 30 * 64


def test_a_verification_pack_checks_its_signatures_and_reads_its_anchors() -> None:
    files = {"receipt.jws": (VGOOD + "\n").encode()}
    data = make(files, {"receipt.jws": "receipt_signature"}, kind="verification", receipt_id=VID)
    v = verify_evidence_pack_proofs(
        data, KEYS, expected_kind="verification", expected_receipt_id=VID
    )
    assert v.pack.result == "valid"
    assert v.signatures is not None and [s.result for s in v.signatures] == ["valid"]
    assert v.anchors == []  # its anchor files are read now: this pack has none
    other = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1b02"
    data = make(files, {"receipt.jws": "receipt_signature"}, kind="verification", receipt_id=other)
    v = verify_evidence_pack_proofs(
        data, KEYS, expected_kind="verification", expected_receipt_id=other
    )
    assert v.signatures is not None and [s.result for s in v.signatures] == ["malformed"]


def test_a_pack_without_a_receipt_signature_file_has_no_signatures() -> None:
    files = {"README.txt": b"x"}
    data = make(files, {"README.txt": "readme"})
    v = run(data)
    assert v.pack.result == "valid" and v.signatures == [] and v.anchors == []


@pytest.mark.parametrize(
    "raw",
    [b"\xff\xfe", b"a\r\nb\r\n", b"\n\n", GOOD.encode() + b"\n\n" + GOOD.encode(), b"x\n" * 65],
)
def test_receipt_signature_lines_that_are_not_lines_of_jws_are_never_valid(raw: bytes) -> None:
    data = make({"receipt.jws": raw}, {"receipt.jws": "receipt_signature"})
    signatures = run(data).signatures
    assert signatures is not None
    assert [s.result for s in signatures][:1] != ["valid"] or raw.startswith(GOOD.encode())
    assert len(signatures) == (1 if raw == b"\xff\xfe" else len(raw.splitlines()))


def test_a_signature_of_a_revoked_or_retired_key_keeps_its_own_result() -> None:
    cases = {c["expected"]["result"]: c for c in ACTION["cases"] if c["jwks"] == "main"}
    for result in ("key_revoked", "valid_key_retired"):
        line = cases[result]["jws"]
        rid = part(line, 1)["action_id"]
        data = make(
            {"receipt.jws": f"{line}\n".encode()},
            {"receipt.jws": "receipt_signature"},
            receipt_id=rid,
        )
        signatures = run(data, expected_receipt_id=rid).signatures
        assert signatures is not None and [s.result for s in signatures] == [result]
        # what a revoked key's JWS says is untrusted, but it is still for another receipt
        data = make(
            {"receipt.jws": f"{line}\n".encode()},
            {"receipt.jws": "receipt_signature"},
            receipt_id=OTHER_ID,
        )
        signatures = run(data, expected_receipt_id=OTHER_ID).signatures
        assert signatures is not None and [s.result for s in signatures] == ["malformed"]


def test_a_repeated_key_in_an_anchor_entry_is_malformed() -> None:
    text = json.dumps([ENTRY])
    repeated = text.replace('"tree_size": 16', '"tree_size": 16, "tree_size": 16')
    assert repeated != text
    assert anchor_result(raw=repeated.encode(), root=ROOT) == "malformed"
    assert anchor_result(raw=text.encode(), root=ROOT) == "included"


def test_the_pack_listing_a_foreign_period_root_without_json_is_not_an_anchor() -> None:
    files = {"anchors/2026-12-24.root": ROOT, "receipt.jws": (GOOD + "\n").encode()}
    data = make(
        files, {"anchors/2026-12-24.root": "merkle_root", "receipt.jws": "receipt_signature"}
    )
    assert run(data).anchors == []


def test_an_anchor_with_no_signature_line_to_name_is_malformed() -> None:
    assert anchor_result(lines=[], entries=[ENTRY], root=ROOT) == "malformed"
    assert anchor_result(lines=["x.y.z"], entries=[ENTRY], root=ROOT) == "malformed"


def test_an_entry_of_another_kid_is_matched_to_the_line_of_that_kid() -> None:
    v = run(action_pack(lines=[GOOD], entries=[{**ENTRY, "receipt_version": 99}], root=ROOT))
    assert [a.result for a in v.anchors] == ["malformed"]


def test_an_anchor_is_included_only_for_a_line_whose_signature_holds() -> None:
    # ADR-023 §4.2: "a caller checks both, and the receipt-level helper does": the pack-level
    # helper ties them, so an anchor of a forged or foreign line is never `included`
    tampered = GOOD[:-4] + ("AAAA" if not GOOD.endswith("AAAA") else "BBBB")
    entry, root = anchor_for(tampered)
    v = run(action_pack(lines=[tampered], entries=[entry], root=root))
    assert [s.result for s in v.signatures] == ["invalid_signature"]
    assert [(a.result, a.signature_index) for a in v.anchors] == [("signature_not_valid", 0)]
    foreign = run(
        action_pack(receipt_id=OTHER_ID, entries=[ENTRY], root=ROOT), expected_receipt_id=OTHER_ID
    )
    assert [s.result for s in foreign.signatures] == ["malformed"]
    assert [a.result for a in foreign.anchors] == ["signature_not_valid"]
    good = run(action_pack(entries=[ENTRY], root=ROOT))
    assert [a.result for a in good.anchors] == ["included"]
