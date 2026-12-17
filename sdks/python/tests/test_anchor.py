"""The Merkle tree of RFC 9162 §2.1 and verify_anchor_proof (ADR-023 §2.2, §4.2, §9 items 1 and 2):
the Certificate Transparency reference data (transparency-dev/merkle `testonly`), every index of
trees of 1 to 65 leaves, and the shared vectors of tests/contract/fixtures/receipt-anchors/, the
same the TypeScript SDK passes (packages/sdk-ts/test/anchor.test.ts)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from levyrail import (
    AnchorProofVerdict,
    inclusion_path,
    inclusion_path_length,
    leaf_hash,
    node_hash,
    root_from_inclusion_path,
    tree_hash,
    verify_anchor_proof,
)

FIXTURES = Path(__file__).resolve().parents[3] / "tests" / "contract" / "fixtures"
CASES: list[dict[str, Any]] = json.loads(
    (FIXTURES / "receipt-anchors" / "anchors.json").read_text("utf-8")
)["cases"]

# transparency-dev/merkle testonly/constants.go: LeafInputs, RootHashes and NodeHashes (RFC 6962)
CT_LEAVES = [
    bytes.fromhex(h)
    for h in (
        "",
        "00",
        "10",
        "2021",
        "3031",
        "40414243",
        "5051525354555657",
        "606162636465666768696a6b6c6d6e6f",
    )
]
CT_ROOTS = [
    "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
    "fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125",
    "aeb6bcfe274b70a14fb067a5e5578264db0fa9b51af5e0ba159158f329e06e77",
    "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7",
    "4e3bbb1f7b478dcfe71fb631631519a3bca12c9aefca1612bfce4c13a86264d4",
    "76e67dadbcdf1e10e1b74ddc608abd2f98dfb16fbce75277b5232a127f2087ef",
    "ddb89be403809e325750d3d263cd78929c2942b7942a34b77e122c9594a74c8c",
    "5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328",
]
CT_NODES = [
    [
        "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
        "96a296d224f285c67bee93c30f8a309157f0daa35dc5b87e410b78630a09cfc7",
        "0298d122906dcfc10892cb53a73992fc5b9f493ea4c9badb27b791b4127a7fe7",
        "07506a85fd9dd2f120eb694f86011e5bb4662e5c415a62917033d4a9624487e7",
        "bc1a0643b12e4d2d7c77918f44e0f4f79a838b6cf9ec5b5c283e1f4d88599e6b",
        "4271a26be0d8a84f0bd54c8c302e7cb3a3b5d1fa6780a40bcce2873477dab658",
        "b08693ec2e721597130641e8211e7eedccb4c26413963eee6c1e2ed16ffb1a5f",
        "46f6ffadd3d06a09ff3c5860d2755c8b9819db7df44251788c7d8e3180de8eb1",
    ],
    [
        "fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125",
        "5f083f0a1a33ca076a95279832580db3e0ef4584bdff1f54c8a360f50de3031e",
        "0ebc5d3437fbe2db158b9f126a1d118e308181031d0a949f8dededebc558ef6a",
        "ca854ea128ed050b41b35ffc1b87b8eb2bde461e9e3b5596ece6b9d5975a0ae0",
    ],
    [
        "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7",
        "6b47aaf29ee3c2af9af889bc1fb9254dabd31177f16232dd6aab035ca39bf6e4",
    ],
]


def test_the_certificate_transparency_reference_hashes() -> None:
    leaves = [leaf_hash(x) for x in CT_LEAVES]
    assert [x.hex() for x in leaves] == CT_NODES[0]
    for n in range(1, 9):
        assert tree_hash(leaves[:n]).hex() == CT_ROOTS[n - 1], n


def test_the_reference_inclusion_paths_of_the_complete_tree_of_8() -> None:
    leaves = [leaf_hash(x) for x in CT_LEAVES]
    for i in range(8):
        want = [CT_NODES[0][i ^ 1], CT_NODES[1][(i >> 1) ^ 1], CT_NODES[2][(i >> 2) ^ 1]]
        assert [p.hex() for p in inclusion_path(i, leaves)] == want, i


def test_every_index_of_trees_of_1_to_65_leaves() -> None:
    every = [leaf_hash(bytes((i & 0xFF, i >> 8))) for i in range(65)]
    for size in range(1, 66):
        leaves = every[:size]
        root = tree_hash(leaves)
        for i in range(size):
            path = inclusion_path(i, leaves)
            assert len(path) == inclusion_path_length(i, size)
            assert root_from_inclusion_path(leaves[i], i, size, path) == root
            if path:
                assert root_from_inclusion_path(leaves[i], i, size, path[1:]) is None
            assert root_from_inclusion_path(leaves[i], i, size, [*path, leaves[i]]) is None
            if len(path) >= 2:
                swapped = [path[1], path[0], *path[2:]]
                assert root_from_inclusion_path(leaves[i], i, size, swapped) != root
        assert root_from_inclusion_path(every[0], size, size, []) is None
        assert root_from_inclusion_path(every[0], -1, size, []) is None


def test_a_leaf_is_never_read_as_an_inner_node() -> None:
    a, b = bytes([1]) * 32, bytes([2]) * 32
    assert leaf_hash(a + b) != node_hash(a, b)


@pytest.mark.parametrize(
    ("index", "size"), [(0, 0), (1, 1), (-1, 4), (0.5, 4), (0, 2.5), (True, 4), (0, float("nan"))]
)
def test_sizes_and_indexes_that_are_not_a_trees(index: Any, size: Any) -> None:
    assert inclusion_path_length(index, size) is None


def test_path_lengths() -> None:
    assert inclusion_path_length(0, 1) == 0
    assert inclusion_path_length(5, 2**20) == 20


def name(case: dict[str, Any]) -> str:
    return str(case["name"])


@pytest.mark.parametrize("case", CASES, ids=name)
def test_the_shared_vectors(case: dict[str, Any]) -> None:
    v = verify_anchor_proof(case["jws"], case["anchor"])
    got: dict[str, Any] = {"result": v.result}
    if v.root is not None:
        got.update(root=v.root, period=v.period, tree_size=v.tree_size)
    assert got == case["expected"]


def test_covers_every_result() -> None:
    seen = {c["expected"]["result"] for c in CASES}
    assert seen >= {"included", "not_included", "label_mismatch", "malformed"}


def test_never_raises_on_input_out_of_form() -> None:
    good = CASES[0]
    for jws, anchor in [
        (good["jws"], None),
        (good["jws"], "x"),
        (good["jws"], {**good["anchor"], "path": "x"}),
        (good["jws"], {**good["anchor"], "chains": [None]}),
        (good["jws"], {**good["anchor"], "tree_size": float("inf")}),
        (good["jws"], {**good["anchor"], "leaf_index": 10**400}),
        ("A" * 30000 + ".a.a", good["anchor"]),
        ("é.a.a", good["anchor"]),
        (7, good["anchor"]),
    ]:
        assert verify_anchor_proof(jws, anchor) == AnchorProofVerdict("malformed")
