"""Receipt anchoring, off-line part (ADR-023 §2.2, §4.2): the Merkle tree of RFC 9162 §2.1 with
SHA-256, and `verify_anchor_proof`, which checks that a receipt's JWS is a leaf of the tree whose
root an anchor entry names. The same steps, order and results as the TypeScript SDK
(packages/sdk-ts/src/anchor/), which the shared vectors of tests/contract/fixtures/receipt-anchors/
hold together. Standard library only. It does not check the signature (`verify_receipt`) and reads
no chain."""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import re
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any, Literal

from levyrail._confirmation import _MAX_CONFIRMATION_JWS

AnchorProofResult = Literal["included", "not_included", "label_mismatch", "malformed"]

#: The kinds of JWS an anchor entry can be for (ADR-023 §4.1, amended 25/12/2026): each has its own
#: entry schema and labels, and an entry is never read with another kind's keys.
AnchorKind = Literal["receipt", "verification", "confirmation"]


@dataclass(frozen=True)
class AnchorProofVerdict:
    """The result and, for `included`, what the proof binds the JWS to. `period` is a label, never
    a time claim."""

    result: AnchorProofResult
    root: str | None = None
    period: str | None = None
    tree_size: int | None = None


#: The networks an anchor may name (ADR-023 §5.1), by CAIP-2 id.
ANCHOR_CHAINS: tuple[str, ...] = (
    "eip155:8453",
    "eip155:84532",
    "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
)

#: The test networks of ANCHOR_CHAINS. A deployment anchors on test networks only or mainnets
#: only, so an entry naming both is malformed, as the contract, the database and the receipt page
#: refuse it.
ANCHOR_TEST_CHAINS: tuple[str, ...] = (
    "eip155:84532",
    "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
)

_HEX32 = re.compile(r"[0-9a-f]{64}")
_KID = re.compile(r"lr-[0-9]{4}(0[1-9]|1[0-2])-[0-9a-f]{8}")
_PERIOD = re.compile(r"([0-9]{4})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])")
_BLOCK = re.compile(r"0|[1-9][0-9]{0,19}")
_EVM_TX = re.compile(r"0x[0-9a-f]{64}")
_SOLANA_TX = re.compile(r"[1-9A-HJ-NP-Za-km-z]{64,88}")
_TIME = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z")
_JWS = re.compile(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")
_MAX_JWS = 22029
_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
#: The header `typ` of each kind of JWS (ADR-018 §6, ADR-032, ADR-034 §3.3): the leaf is the same
#: for all of them, so this is what tells an entry's own JWS from another kind's.
_TYPS: dict[str, str] = {
    "receipt": "levyrail-receipt+jws",
    "verification": "levyrail-verification+jws",
    "confirmation": "levyrail-confirmation+jws",
}
_SCHEMAS: dict[str, str] = {
    "receipt": "levyrail.receipt_anchor.v1",
    "verification": "levyrail.verification_anchor.v1",
    "confirmation": "levyrail.confirmation_anchor.v1",
}
_MIN_TREE = 16
_MAX_TREE = 2**20
_MAX_SAFE_INTEGER = 2**53 - 1
_BODY_KEYS = ("period", "tree_size", "leaf_index", "salt", "path", "root", "chains")
_ENTRY_KEYS: dict[str, frozenset[str]] = {
    "receipt": frozenset(("schema", "receipt_version", "kid", *_BODY_KEYS)),
    "verification": frozenset(("schema", "kid", *_BODY_KEYS)),
    "confirmation": frozenset(("schema", "confirmation_id", "kid", *_BODY_KEYS)),
}
_CHAIN_KEYS = frozenset(("chain", "tx", "status", "block", "block_time"))
#: The day's RFC 3161 timestamp on an entry (ADR-035 §3.4): optional, outside the signature and
#: outside the leaf, so it never changes whether a proof is `included`.
_TIMESTAMP_KEYS = frozenset(("status", "gen_time", "tsa", "token_sha256"))
_TSA = re.compile(r"[\x20-\x7e]{1,256}")


def leaf_hash(data: bytes) -> bytes:
    """RFC 9162 §2.1.1: the hash of one leaf's data."""
    return hashlib.sha256(b"\x00" + data).digest()


def node_hash(left: bytes, right: bytes) -> bytes:
    """RFC 9162 §2.1.1: the hash of an inner node."""
    return hashlib.sha256(b"\x01" + left + right).digest()


def _split(n: int) -> int:
    """The largest power of two strictly below `n` (n >= 2)."""
    k = 1
    while k * 2 < n:
        k *= 2
    return k


def _int(x: Any) -> int | None:
    """A JSON number that is a safe integer (`Number.isSafeInteger`), as an int; else None."""
    if isinstance(x, bool) or not isinstance(x, (int, float)):
        return None
    if isinstance(x, float) and not x.is_integer():
        return None
    n = int(x)
    return n if -_MAX_SAFE_INTEGER <= n <= _MAX_SAFE_INTEGER else None


def inclusion_path_length(index: int, size: int) -> int | None:
    """The number of hashes in the inclusion path of leaf `index` in a tree of `size` leaves
    (RFC 9162 §2.1.3.1), or None when `index` is not a leaf of that tree."""
    m, s = _int(index), _int(size)
    if m is None or s is None or s < 1 or m < 0 or m >= s:
        return None
    n = 0
    while s > 1:
        k = _split(s)
        if m < k:
            s = k
        else:
            m, s = m - k, s - k
        n += 1
    return n


def root_from_inclusion_path(
    leaf: bytes, index: int, size: int, path: Sequence[bytes]
) -> bytes | None:
    """RFC 9162 §2.1.3.2: the root an inclusion path gives for a leaf hash at `index` in a tree of
    `size` leaves, or None when the path cannot be one of that tree."""
    want = inclusion_path_length(index, size)
    if want is None or len(path) != want or len(leaf) != 32 or any(len(p) != 32 for p in path):
        return None
    fn, sn = int(index), int(size) - 1
    r = bytes(leaf)
    for p in path:
        if sn == 0:
            return None
        if fn % 2 == 1 or fn == sn:
            r = node_hash(p, r)
            while fn % 2 == 0 and fn != 0:
                fn, sn = fn // 2, sn // 2
        else:
            r = node_hash(r, p)
        fn, sn = fn // 2, sn // 2
    return r if sn == 0 else None


def tree_hash(leaves: Sequence[bytes]) -> bytes:
    """RFC 9162 §2.1.1: the Merkle Tree Hash of a list of leaf hashes (at least one)."""
    if not leaves:
        raise ValueError("a tree has at least one leaf")
    if len(leaves) == 1:
        return bytes(leaves[0])
    k = _split(len(leaves))
    return node_hash(tree_hash(leaves[:k]), tree_hash(leaves[k:]))


def inclusion_path(index: int, leaves: Sequence[bytes]) -> list[bytes]:
    """RFC 9162 §2.1.3.1: the inclusion path of leaf `index` among `leaves` (leaf hashes)."""
    if inclusion_path_length(index, len(leaves)) is None:
        raise ValueError("index is not a leaf of this tree")
    if len(leaves) == 1:
        return []
    k = _split(len(leaves))
    if index < k:
        return [*inclusion_path(index, leaves[:k]), tree_hash(leaves[k:])]
    return [*inclusion_path(index - k, leaves[k:]), tree_hash(leaves[:k])]


def _is_date(p: str) -> bool:
    """A date that exists (year 0001 or later)."""
    if _PERIOD.fullmatch(p) is None:
        return False
    try:
        date.fromisoformat(p)
    except ValueError:
        return False
    return True


def _is_chain_entry(x: Any) -> bool:
    if not isinstance(x, dict) or set(x) != _CHAIN_KEYS:
        return False
    chain, status = x["chain"], x["status"]
    if not isinstance(chain, str) or chain not in ANCHOR_CHAINS:
        return False
    if not isinstance(status, str) or status not in ("pending", "anchored", "unknown"):
        return False
    tx, block, time = x["tx"], x["block"], x["block_time"]
    if status != "anchored":
        return tx is None and block is None and time is None
    tx_form = _EVM_TX if chain.startswith("eip155:") else _SOLANA_TX
    return (
        isinstance(tx, str)
        and tx_form.fullmatch(tx) is not None
        and isinstance(block, str)
        and _BLOCK.fullmatch(block) is not None
        and isinstance(time, str)
        and _TIME.fullmatch(time) is not None
        and _is_time(time)
    )


def _is_timestamp(x: Any) -> bool:
    """`AnchorTimestamp` of the contract: `gen_time`, `tsa` and `token_sha256` are set exactly when
    `status` is `stamped`; `tsa` is printable ASCII, 1 to 256 characters. A `gen_time` in the year
    0000 is refused here, as in the TypeScript verifier, though the contract's schema takes it."""
    if not isinstance(x, dict) or set(x) != _TIMESTAMP_KEYS:
        return False
    status, gen_time, tsa, token = x["status"], x["gen_time"], x["tsa"], x["token_sha256"]
    if not isinstance(status, str) or status not in ("pending", "stamped", "failed"):
        return False
    if status != "stamped":
        return gen_time is None and tsa is None and token is None
    return (
        isinstance(gen_time, str)
        and _TIME.fullmatch(gen_time) is not None
        and _is_time(gen_time)
        and isinstance(tsa, str)
        and _TSA.fullmatch(tsa) is not None
        and isinstance(token, str)
        and _HEX32.fullmatch(token) is not None
    )


def _is_time(t: str) -> bool:
    """A time that exists (year 0001 or later), in the form `YYYY-MM-DDTHH:MM:SS.mmmZ`."""
    try:
        datetime.strptime(t, "%Y-%m-%dT%H:%M:%S.%fZ")
    except ValueError:
        return False
    return True


@dataclass(frozen=True)
class _Entry:
    receipt_version: int | None
    confirmation_id: str | None
    kid: str
    period: str
    tree_size: int
    leaf_index: int
    salt: str
    path: list[str]
    root: str


def _parse_entry(a: Any, kind: str = "receipt") -> _Entry | None:
    """ADR-023 §4.2 step 1: the entry is exactly the schema of the JWS's kind, or None."""
    if kind not in _SCHEMAS or not isinstance(a, dict):
        return None
    keys = set(a)
    if keys not in (_ENTRY_KEYS[kind], _ENTRY_KEYS[kind] | {"timestamp"}):
        return None
    if "timestamp" in a and not _is_timestamp(a["timestamp"]):
        return None
    if a["schema"] != _SCHEMAS[kind] or not isinstance(a["schema"], str):
        return None
    version = _int(a["receipt_version"]) if kind == "receipt" else None
    size, index = _int(a["tree_size"]), _int(a["leaf_index"])
    cid = a["confirmation_id"] if kind == "confirmation" else None
    kid, period, salt, path, root, chains = (
        a["kid"],
        a["period"],
        a["salt"],
        a["path"],
        a["root"],
        a["chains"],
    )
    if kind == "receipt" and (version is None or version < 1):
        return None
    if kind == "confirmation" and (not isinstance(cid, str) or _UUID.fullmatch(cid) is None):
        return None
    if not isinstance(kid, str) or _KID.fullmatch(kid) is None:
        return None
    if not isinstance(period, str) or not _is_date(period):
        return None
    if size is None or not _MIN_TREE <= size <= _MAX_TREE or size & (size - 1) != 0:
        return None
    if index is None:
        return None
    if not isinstance(salt, str) or _HEX32.fullmatch(salt) is None:
        return None
    if not isinstance(root, str) or _HEX32.fullmatch(root) is None:
        return None
    if not isinstance(path, list) or len(path) > 20:
        return None
    if not all(isinstance(p, str) and _HEX32.fullmatch(p) is not None for p in path):
        return None
    if not isinstance(chains, list) or not 1 <= len(chains) <= len(ANCHOR_CHAINS):
        return None
    if not all(_is_chain_entry(c) for c in chains):
        return None
    names = [c["chain"] for c in chains]
    if any(names[i - 1] >= names[i] for i in range(1, len(names))):
        return None
    tests = sum(1 for n in names if n in ANCHOR_TEST_CHAINS)
    if tests not in (0, len(names)):
        return None
    return _Entry(version, cid, kid, period, size, index, salt, path, root)


def _json_part(s: str) -> Any:
    """A base64url part of the JWS as JSON, read as JSON.parse would; None when it is not one."""
    if len(s) % 4 == 1:
        return None
    try:
        raw = base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
        return json.loads(raw.decode("utf-8"), parse_int=float, parse_constant=_no_constant)
    except (ValueError, binascii.Error, RecursionError):
        return None


def _no_constant(name: str) -> Any:
    raise ValueError(f"{name} is not JSON")


def verify_anchor_proof(
    jws: Any, anchor: Any, *, kind: AnchorKind = "receipt"
) -> AnchorProofVerdict:
    """Checks one anchor entry against a JWS (ADR-023 §4.2), off-line, in this order:
    the entry's schema; `0 <= leaf_index < tree_size`; the path's RFC 9162 length for that index
    and size; the root recomputed from the leaf `salt ‖ jws` and the path (`not_included` when it
    differs); the JWS's labels against the entry's (`label_mismatch`): `kid` and `receipt_version`
    for a receipt, `kid` alone for a verification, `confirmation_id` and `kid` for a confirmation.
    `kind` names the JWS, and so the entry schema it must have (amended 25/12/2026): an entry of
    another schema, or with another kind's keys, is `malformed`. The JWS is taken as the API serves
    it, its ASCII bytes. The signature is not checked here. Untrusted input never raises."""
    malformed = AnchorProofVerdict("malformed")
    longest = (
        _MAX_JWS if kind == "receipt" else _MAX_CONFIRMATION_JWS
    )  # 22029, 22036 for the others
    if not isinstance(jws, str) or len(jws) > longest or _JWS.fullmatch(jws) is None:
        return malformed
    a = _parse_entry(anchor, kind)
    if a is None or not 0 <= a.leaf_index < a.tree_size:
        return malformed
    h, p, _ = jws.split(".")
    header, payload = _json_part(h), _json_part(p)
    typ = header.get("typ") if isinstance(header, dict) else None
    if (kind == "receipt" and typ in (_TYPS["verification"], _TYPS["confirmation"])) or (
        kind != "receipt" and typ != _TYPS[kind]
    ):
        return malformed  # the JWS is of another kind than the entry's schema (ADR-023 §4.2)
    leaf = leaf_hash(bytes.fromhex(a.salt) + jws.encode("ascii"))
    root = root_from_inclusion_path(
        leaf, a.leaf_index, a.tree_size, [bytes.fromhex(p) for p in a.path]
    )
    if root is None:
        return malformed
    if root.hex() != a.root:
        return AnchorProofVerdict("not_included")
    if not isinstance(header, dict) or not isinstance(payload, dict):
        return malformed
    kid = header.get("kid")
    if not isinstance(kid, str) or kid != a.kid:
        return AnchorProofVerdict("label_mismatch")
    if kind == "receipt" and _int(payload.get("receipt_version")) != a.receipt_version:
        return AnchorProofVerdict("label_mismatch")
    if kind == "confirmation" and payload.get("confirmation_id") != a.confirmation_id:
        return AnchorProofVerdict("label_mismatch")
    return AnchorProofVerdict("included", a.root, a.period, a.tree_size)
