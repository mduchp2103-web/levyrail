"""Writes anchors.json, the shared vectors of one anchor entry (ADR-023 §4.2 `verifyAnchorProof`,
§9 items 1 and 2). Run from the repository root (standard library only):

    python3 tests/contract/fixtures/receipt-anchors/generate_anchors.py

The JWSs come from ../signed-receipts/jws.json (TEST KEYS only). Salts and dummy leaves come from a
fixed public seed, so the output is reproducible; none is a salt Levyrail ever stored. The tree is
built here by the recursive definition of RFC 9162 §2.1, apart from the libraries under test.
"""

import copy
import hashlib
import json
from pathlib import Path

HERE = Path(__file__).parent
JWS = json.loads((HERE.parent / "signed-receipts" / "jws.json").read_text("utf-8"))
CASES = []


def det(label: str) -> bytes:
    return hashlib.sha256(f"levyrail anchor TEST vector: {label}".encode()).digest()


def h_leaf(data: bytes) -> bytes:
    return hashlib.sha256(b"\x00" + data).digest()


def h_node(a: bytes, b: bytes) -> bytes:
    return hashlib.sha256(b"\x01" + a + b).digest()


def split(n: int) -> int:
    k = 1
    while k * 2 < n:
        k *= 2
    return k


def mth(leaves):
    if len(leaves) == 1:
        return leaves[0]
    k = split(len(leaves))
    return h_node(mth(leaves[:k]), mth(leaves[k:]))


def path(m, leaves):
    if len(leaves) == 1:
        return []
    k = split(len(leaves))
    if m < k:
        return path(m, leaves[:k]) + [mth(leaves[k:])]
    return path(m - k, leaves[k:]) + [mth(leaves[:k])]


def by_name(name):
    return next(c["jws"] for c in JWS["cases"] if c["name"] == name)


GOOD = by_name("valid: an active key")
RETIRED = by_name("a retired key")


def batch(real, size, tag):
    """real: list of (salt, jws). Returns {jws: entry fields} for a tree of `size` leaves."""
    leaves = [(h_leaf(s + j.encode("ascii")), s, j) for s, j in real]
    leaves += [(h_leaf(det(f"{tag} dummy {i}")), None, None) for i in range(size - len(real))]
    leaves.sort(key=lambda x: x[0])
    hashes = [x[0] for x in leaves]
    root = mth(hashes)
    out = {}
    for i, (_, s, j) in enumerate(leaves):
        if j is not None:
            out[j] = {
                "tree_size": size,
                "leaf_index": i,
                "salt": s.hex(),
                "path": [p.hex() for p in path(i, hashes)],
                "root": root.hex(),
            }
    return out


def labels(jws):
    import base64

    h, p, _ = jws.split(".")
    dec = lambda s: json.loads(base64.urlsafe_b64decode(s + "=" * (-len(s) % 4)))  # noqa: E731
    return dec(h)["kid"], dec(p)["receipt_version"]


BASE_ANCHORED = {
    "chain": "eip155:8453",
    "tx": "0x" + det("base tx").hex(),
    "status": "anchored",
    "block": "24681012",
    "block_time": "2026-12-17T00:16:04.000Z",
}
SOLANA_PENDING = {
    "chain": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    "tx": None,
    "status": "pending",
    "block": None,
    "block_time": None,
}


def entry(jws, fields, period="2026-12-16", chains=None):
    kid, version = labels(jws)
    return {
        "schema": "levyrail.receipt_anchor.v1",
        "receipt_version": version,
        "kid": kid,
        "period": period,
        **fields,
        "chains": copy.deepcopy(chains or [BASE_ANCHORED, SOLANA_PENDING]),
    }


def case(name, jws, anchor, result):
    expected = {"result": result}
    if result == "included":
        expected.update(root=anchor["root"], period=anchor["period"], tree_size=anchor["tree_size"])
    CASES.append({"name": name, "jws": jws, "anchor": anchor, "expected": expected})


B16 = batch([(det("salt good"), GOOD), (det("salt retired"), RETIRED)], 16, "b16")
B32 = batch([(det("salt good 32"), GOOD)], 32, "b32")
A = entry(GOOD, B16[GOOD])
R = entry(RETIRED, B16[RETIRED])

# included
case("included, a tree of 16", GOOD, A, "included")
case("included, another leaf of the same tree", RETIRED, R, "included")
case("included, a tree of 32", GOOD, entry(GOOD, B32[GOOD]), "included")
case("included, one chain only", GOOD, {**A, "chains": [SOLANA_PENDING]}, "included")
case("included, test networks", GOOD,
     {**A, "chains": [{**BASE_ANCHORED, "chain": "eip155:84532"},
                      {**SOLANA_PENDING, "chain": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"}]},
     "included")
case("included, an unknown chain status", GOOD,
     {**A, "chains": [{**SOLANA_PENDING, "status": "unknown"}]}, "included")


def mutate(name, result, **changes):
    case(name, GOOD, {**A, **changes}, result)


# not_included: the recomputed root differs
mutate("another salt", "not_included", salt=det("other salt").hex())
mutate("another root", "not_included", root=det("other root").hex())
p = list(A["path"])
p[0], p[1] = p[1], p[0]
mutate("two siblings swapped", "not_included", path=p)
mutate("another leaf index", "not_included", leaf_index=(A["leaf_index"] + 1) % 16)
case("another receipt's JWS under this entry", RETIRED, {**A, "receipt_version": labels(RETIRED)[1],
     "kid": labels(RETIRED)[0]}, "not_included")
case("the JWS one character changed", GOOD[:-1] + ("A" if GOOD[-1] != "A" else "B"), A,
     "not_included")
# label_mismatch: the root holds, the labels differ from the JWS
mutate("another kid label", "label_mismatch", kid="lr-202612-00000000")
mutate("another receipt_version label", "label_mismatch", receipt_version=A["receipt_version"] + 1)

# malformed
mutate("a path one hash short", "malformed", path=A["path"][:-1])
mutate("a path one hash long", "malformed", path=A["path"] + [det("extra").hex()])
mutate("leaf_index equal to tree_size", "malformed", leaf_index=16)
mutate("a negative leaf_index", "malformed", leaf_index=-1)
mutate("a tree_size that is not a power of two", "malformed", tree_size=24)
mutate("a tree_size below 16", "malformed", tree_size=8, path=A["path"][:3])
mutate("a tree_size above 2^20", "malformed", tree_size=2**21)
mutate("a tree_size written as a string", "malformed", tree_size="16")
mutate("a salt in upper case", "malformed", salt=A["salt"].upper())
mutate("a salt of 31 bytes", "malformed", salt=A["salt"][:62])
mutate("a hash in the path in upper case", "malformed", path=[A["path"][0].upper()] + A["path"][1:])
mutate("another schema", "malformed", schema="levyrail.receipt_anchor.v2")
mutate("a period that does not exist", "malformed", period="2026-02-30")
mutate("a receipt_version of 0", "malformed", receipt_version=0)
mutate("a kid out of form", "malformed", kid="lr-202613-00000000")
mutate("no chains", "malformed", chains=[])
mutate("chains out of order", "malformed", chains=[SOLANA_PENDING, BASE_ANCHORED])
mutate("a chain twice", "malformed", chains=[BASE_ANCHORED, BASE_ANCHORED])
mutate("an unlisted chain", "malformed", chains=[{**BASE_ANCHORED, "chain": "eip155:1"}])
mutate("a mainnet and a test network together", "malformed",
       chains=[BASE_ANCHORED, {**SOLANA_PENDING, "chain": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"}])
mutate("a test network and a mainnet together", "malformed",
       chains=[{**BASE_ANCHORED, "chain": "eip155:84532"}, SOLANA_PENDING])
mutate("anchored without a transaction", "malformed", chains=[{**BASE_ANCHORED, "tx": None}])
mutate("pending with a transaction", "malformed",
       chains=[{**SOLANA_PENDING, "tx": "5" * 87}])
mutate("a Solana signature on Base", "malformed", chains=[{**BASE_ANCHORED, "tx": "5" * 87}])
mutate("a block time that does not exist", "malformed",
       chains=[{**BASE_ANCHORED, "block_time": "2026-02-30T00:16:04.000Z"}])
case("an extra member", GOOD, {**A, "note": "x"}, "malformed")
case("a member missing", GOOD, {k: v for k, v in A.items() if k != "root"}, "malformed")
case("a chain entry with an extra member", GOOD, {**A, "chains": [{**BASE_ANCHORED, "x": 1}]},
     "malformed")
case("the entry is not an object", GOOD, [A], "malformed")
case("a JWS that is not compact", "a.b", A, "malformed")
case("a JWS that is not a string", None, A, "malformed")

doc = {
    "_about": "verifyAnchorProof (ADR-023 §4.2): each case gives a compact JWS (from "
    "../signed-receipts/jws.json, TEST KEYS only), an anchor entry, and the expected result, with "
    "root, period and tree_size for included. Salts and dummy leaves come from a fixed public seed. "
    "Written by generate_anchors.py.",
    "cases": CASES,
}
(HERE / "anchors.json").write_text(json.dumps(doc, indent=2) + "\n")
