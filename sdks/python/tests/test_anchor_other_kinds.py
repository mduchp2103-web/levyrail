"""`verify_anchor_proof` for the two other kinds of JWS (ADR-023 §4.1, §4.2 as amended 25/12/2026,
ADR-034 §3.3): a verification receipt (`levyrail.verification_anchor.v1`, label `kid`) and a
confirmation (`levyrail.confirmation_anchor.v1`, labels `confirmation_id` and `kid`). The leaf is
the same, `salt ‖ jws`; the schema, the keys and the labels differ, and an entry is never read with
another kind's keys."""

from __future__ import annotations

import base64
import json
from typing import Any

import pytest

from levyrail import verify_anchor_proof
from levyrail._anchor import inclusion_path, leaf_hash, tree_hash

KID = "lr-202612-aabbccdd"
CID = "5b0a4c3e-1f6d-4a8e-9c27-3d1e8f0a6b42"
SALT = "ab" * 32
R_SCHEMA = "levyrail.receipt_anchor.v1"
CHAIN = {
    "chain": "eip155:84532",
    "tx": None,
    "status": "pending",
    "block": None,
    "block_time": None,
}


def b64(obj: Any) -> str:
    return base64.urlsafe_b64encode(json.dumps(obj).encode()).decode().rstrip("=")


TYP = {
    "receipt": "levyrail-receipt+jws",
    "verification": "levyrail-verification+jws",
    "confirmation": "levyrail-confirmation+jws",
}


def jws_of(payload: dict[str, Any], kid: str = KID, typ: str = "levyrail-receipt+jws") -> str:
    return f"{b64({'alg': 'EdDSA', 'kid': kid, 'typ': typ})}.{b64(payload)}.{'A' * 86}"


def entry_for(jws: str, labels: dict[str, Any], schema: str, index: int = 5) -> dict[str, Any]:
    leaves = [leaf_hash(bytes([i]) * 40) for i in range(16)]
    leaves[index] = leaf_hash(bytes.fromhex(SALT) + jws.encode("ascii"))
    return {
        "schema": schema,
        **labels,
        "period": "2026-12-24",
        "tree_size": 16,
        "leaf_index": index,
        "salt": SALT,
        "path": [h.hex() for h in inclusion_path(index, leaves)],
        "root": tree_hash(leaves).hex(),
        "chains": [CHAIN],
    }


VERIFICATION = jws_of(
    {"schema": "levyrail.verification_receipt.v1", "verification_id": CID}, typ=TYP["verification"]
)
CONFIRMATION = jws_of(
    {"schema": "levyrail.confirmation.v1", "confirmation_id": CID}, typ=TYP["confirmation"]
)
V_ENTRY = entry_for(VERIFICATION, {"kid": KID}, "levyrail.verification_anchor.v1")
C_ENTRY = entry_for(
    CONFIRMATION, {"confirmation_id": CID, "kid": KID}, "levyrail.confirmation_anchor.v1"
)


def test_a_verification_entry_is_proven_by_its_own_schema_and_the_kid_alone() -> None:
    v = verify_anchor_proof(VERIFICATION, V_ENTRY, kind="verification")
    assert (v.result, v.period, v.tree_size) == ("included", "2026-12-24", 16)
    assert v.root == V_ENTRY["root"]


def test_a_confirmation_entry_is_proven_by_its_own_schema_and_two_labels() -> None:
    v = verify_anchor_proof(CONFIRMATION, C_ENTRY, kind="confirmation")
    assert (v.result, v.period, v.tree_size) == ("included", "2026-12-24", 16)


def test_an_entry_is_never_read_with_another_kinds_schema_or_keys() -> None:
    receipt = {**V_ENTRY, "schema": "levyrail.receipt_anchor.v1"}
    for entry, kind in (
        (receipt, "verification"),
        (C_ENTRY, "verification"),
        (V_ENTRY, "confirmation"),
        (V_ENTRY, "receipt"),
        (C_ENTRY, "receipt"),
        ({**V_ENTRY, "receipt_version": 1}, "verification"),  # a verification has one version
        ({k: v for k, v in C_ENTRY.items() if k != "confirmation_id"}, "confirmation"),
        ({**C_ENTRY, "confirmation_id": CID.upper()}, "confirmation"),
        ({**C_ENTRY, "confirmation_id": CID[:-1]}, "confirmation"),
        ({**C_ENTRY, "confirmation_id": 7}, "confirmation"),
    ):
        jws = CONFIRMATION if kind == "confirmation" else VERIFICATION
        assert verify_anchor_proof(jws, entry, kind=kind).result == "malformed", (kind, entry)  # type: ignore[arg-type]


def test_the_default_kind_is_the_receipt_as_before() -> None:
    assert verify_anchor_proof(VERIFICATION, V_ENTRY).result == "malformed"


def test_the_labels_are_compared_after_the_path() -> None:
    wrong_kid = "lr-202612-00000000"
    v = {**V_ENTRY, "kid": wrong_kid}
    assert verify_anchor_proof(VERIFICATION, v, kind="verification").result == "label_mismatch"
    c = {**C_ENTRY, "kid": wrong_kid}
    assert verify_anchor_proof(CONFIRMATION, c, kind="confirmation").result == "label_mismatch"
    other = "1c7a4d2f-6e1b-4b63-8b6f-3c2a7d4e8fa1"
    c = {**C_ENTRY, "confirmation_id": other}
    assert verify_anchor_proof(CONFIRMATION, c, kind="confirmation").result == "label_mismatch"
    # a path that does not hold is not_included, whatever the labels say
    broken = {**C_ENTRY, "root": "00" * 32, "confirmation_id": other}
    assert verify_anchor_proof(CONFIRMATION, broken, kind="confirmation").result == "not_included"


@pytest.mark.parametrize("kind", ["verification", "confirmation"])
def test_a_jws_of_another_kind_in_the_place_of_the_leaf_is_malformed_before_its_root(
    kind: str,
) -> None:
    entry = V_ENTRY if kind == "verification" else C_ENTRY
    other = CONFIRMATION if kind == "verification" else VERIFICATION
    # the header's `typ` is read before the root is recomputed, as the TypeScript verifier does
    assert verify_anchor_proof(other, entry, kind=kind).result == "malformed"  # type: ignore[arg-type]


def of_length(payload: dict[str, Any], total: int, typ: str) -> str:
    """A JWS of exactly `total` characters whose payload still carries the labels."""
    for n in range(total):
        jws = jws_of({**payload, "pad": "x" * n}, typ=typ)
        if len(jws) == total:
            return jws
        if len(jws) > total:
            break
    raise AssertionError(f"no JWS of {total} characters")


def proof(jws: str, labels: dict[str, Any], kind: str, schema: str) -> str:
    return verify_anchor_proof(jws, entry_for(jws, labels, schema), kind=kind).result  # type: ignore[arg-type]


def test_a_verification_or_confirmation_jws_may_be_22036_characters_a_receipt_22029() -> None:
    c = {"schema": "levyrail.confirmation.v1", "confirmation_id": CID}
    labels = {"confirmation_id": CID, "kid": KID}
    assert (
        proof(of_length(c, 22036, TYP["confirmation"]), labels, "confirmation", C_ENTRY["schema"])
        == "included"
    )
    assert (
        proof(of_length(c, 22038, TYP["confirmation"]), labels, "confirmation", C_ENTRY["schema"])
        == "malformed"
    )
    v = {"schema": "levyrail.verification_receipt.v1", "verification_id": CID}
    assert (
        proof(
            of_length(v, 22036, TYP["verification"]),
            {"kid": KID},
            "verification",
            V_ENTRY["schema"],
        )
        == "included"
    )
    assert (
        proof(
            of_length(v, 22038, TYP["verification"]),
            {"kid": KID},
            "verification",
            V_ENTRY["schema"],
        )
        == "malformed"
    )


def test_an_unknown_kind_is_malformed_and_never_raises() -> None:
    assert verify_anchor_proof(VERIFICATION, V_ENTRY, kind="x").result == "malformed"  # type: ignore[arg-type]


def test_a_jws_of_another_kind_is_malformed_by_its_header_type_never_included() -> None:
    # ADR-023 §4.2 step 5: an entry is compared with the JWS of its own kind; the leaf is the same
    # for every kind, so the header `typ` is what tells them apart
    v_on_receipt = jws_of({"verification_id": CID}, typ=TYP["receipt"])
    entry = entry_for(v_on_receipt, {"kid": KID}, V_ENTRY["schema"])
    assert verify_anchor_proof(v_on_receipt, entry, kind="verification").result == "malformed"
    for kind, labels, schema in (
        ("verification", {"kid": KID}, V_ENTRY["schema"]),
        ("confirmation", {"confirmation_id": CID, "kid": KID}, C_ENTRY["schema"]),
    ):
        for typ in (*TYP.values(), "other", None):
            if typ == TYP[kind]:
                continue
            j = jws_of({"confirmation_id": CID}, typ=typ or "")
            if typ is None:  # no `typ` at all
                head = b64({"alg": "EdDSA", "kid": KID})
                j = f"{head}.{j.split('.')[1]}.{'A' * 86}"
            e = entry_for(j, labels, schema)
            assert verify_anchor_proof(j, e, kind=kind).result == "malformed", (kind, typ)  # type: ignore[arg-type]
    # a receipt entry is refused for a JWS that says it is another kind; a receipt's own `typ`
    # is not required, as before
    c_on_receipt_kind = entry_for(CONFIRMATION, {"receipt_version": 1, "kid": KID}, R_SCHEMA)
    assert verify_anchor_proof(CONFIRMATION, c_on_receipt_kind).result == "malformed"
    assert (
        verify_anchor_proof(
            VERIFICATION, entry_for(VERIFICATION, {"receipt_version": 1, "kid": KID}, R_SCHEMA)
        ).result
        == "malformed"
    )
