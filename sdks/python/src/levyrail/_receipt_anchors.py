"""A receipt's anchors, per signature (ADR-023 §4.2 `verify_receipt_anchors`, §4.3): for each entry
of `signatures[]`, its anchor entry, the off-line proof, and the on-line check of each chain the
caller gives an RPC and trusted addresses for. It also gives each signature's "existed by" time and
the one result anchoring adds, `key_revoked_anchored_before`. The same steps, order and results as
packages/sdk-ts/src/anchor/receipt-anchors.ts. An anchor never turns an invalid signature into a
valid one, and `chains[]` from the receipt alone never counts."""

from __future__ import annotations

import weakref
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from levyrail._anchor import AnchorProofVerdict, verify_anchor_proof
from levyrail._anchor_onchain import (
    AnchorChainResult,
    Post,
    _rfc3339_ms,
    check_anchor_on_chain,
)
from levyrail._verify_receipt import LEVYRAIL_ISSUER, SignatureResult, verify_receipt

AnchoredSignatureResult = Literal[
    "valid",
    "valid_key_retired",
    "key_revoked_anchored_before",
    "key_revoked",
    "unknown_kid",
    "invalid_signature",
    "malformed",
    "wrong_issuer",
]


@dataclass(frozen=True)
class TrustedAnchorAddress:
    """One anchor address the reader trusts, with its window (as Levyrail publishes them, §5.4)."""

    address: str
    from_: str
    until: str | None = None


@dataclass(frozen=True)
class AnchorChainTrust:
    """How to read one chain: the reader's own RPC and the addresses the reader trusts on it."""

    rpc_url: str
    addresses: Sequence[TrustedAnchorAddress]


@dataclass(frozen=True)
class AnchorChainCheck:
    """One chain of an anchor entry: `status` is what the receipt says (a label, never a proof);
    `result` is the reader's own check, `not_checked` without an RPC for the chain."""

    chain: str
    status: str
    result: AnchorChainResult | Literal["not_checked"]
    block_time: str | None = None
    block: str | None = None


@dataclass(frozen=True)
class SignatureAnchors:
    """One entry of `signatures[]`, by its `index`.

    - `signature`: its own result (`verify_receipt`), raised from `key_revoked` to
      `key_revoked_anchored_before` when the key is revoked and `existed_by` is before the key's
      `untrusted_from` in the JWKS. The entry's labels and action are checked by
      `verify_receipt_signatures` (ADR-018 §6 step 2), not here.
    - `proof`: the proof of its anchor entry; None when the receipt has none for it.
    - `chains`: one check per chain of the entry, in its order; empty without an included proof.
    - `existed_by`: the earliest block time at which its payload bytes were anchored, read on
      chain by the reader, over every signature of the receipt with the same payload bytes whose
      own signature checked out (`valid`, `valid_key_retired`, `key_revoked`); None when none was.
    - `existed_by_chain`: the chain of `existed_by`."""

    index: int
    signature: AnchoredSignatureResult
    proof: AnchorProofVerdict | None
    chains: tuple[AnchorChainCheck, ...]
    existed_by: str | None
    existed_by_chain: str | None


@dataclass(frozen=True, eq=False)
class ReceiptAnchorsVerdict:
    """The result of `verify_receipt_anchors`. Compared by identity: only the object this library
    made counts as `anchors` for `verify_receipt_signatures`, never an equal copy."""

    signatures: tuple[SignatureAnchors, ...]


#: The verdicts this library made, with the receipt and JWKS each was made for.
_ISSUED: weakref.WeakKeyDictionary[ReceiptAnchorsVerdict, tuple[Any, Any, tuple[bool, ...]]] = (
    weakref.WeakKeyDictionary()
)

#: The results whose signature checked out: only their anchors say when Levyrail's bytes existed.
_SIGNED = frozenset(("valid", "valid_key_retired", "key_revoked"))


class _Absent:
    def __repr__(self) -> str:
        return "ABSENT"


_ABSENT: Any = _Absent()


def anchored_before_of(anchors: Any, receipt: Any, jwks: Any) -> tuple[bool, ...]:
    """For `verify_receipt_signatures`: which entries of `signatures[]` are
    `key_revoked_anchored_before`. `anchors` must be what `verify_receipt_anchors` returned for this
    same receipt and JWKS object; anything else raises TypeError (the caller's error)."""
    made = _ISSUED.get(anchors) if isinstance(anchors, ReceiptAnchorsVerdict) else None
    if made is None or made[0] is not receipt or made[1] is not jwks:
        raise TypeError(
            "anchors is the result of verify_receipt_anchors for this same receipt and jwks"
        )
    return made[2]


def _own(o: Any, k: str) -> Any:
    return o.get(k, _ABSENT) if isinstance(o, dict) else _ABSENT


def _same(a: Any, b: Any) -> bool:
    """JavaScript's `===` between two values read from JSON (absent counts as `undefined`)."""
    if a is _ABSENT or b is _ABSENT:
        return a is b
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a is b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    if isinstance(a, str) and isinstance(b, str):
        return a == b
    return a is None and b is None


def _untrusted_from(jwks: Any, kid: str | None) -> int | None:
    """The `untrusted_from` of the one key with this `kid`, as milliseconds; None if not usable."""
    keys = _own(jwks, "keys")
    if kid is None or not isinstance(keys, list):
        return None
    matches = [k for k in keys if _same(_own(k, "kid"), kid)]
    return _rfc3339_ms(_own(matches[0], "untrusted_from")) if len(matches) == 1 else None


def _trust_of(chains: Mapping[str, AnchorChainTrust | None] | None) -> dict[str, AnchorChainTrust]:
    """The caller's chains, checked before any read: an entry out of form raises TypeError."""
    if chains is None:
        return {}
    if not isinstance(chains, Mapping):
        raise TypeError("chains is a mapping keyed by CAIP-2 id")
    out: dict[str, AnchorChainTrust] = {}
    for chain, t in chains.items():
        if t is None:
            continue
        if not isinstance(t, AnchorChainTrust) or not isinstance(t.addresses, (list, tuple)):
            raise TypeError("each chain is an AnchorChainTrust")
        if len(t.addresses) == 0:
            raise TypeError("each chain has at least one trusted address")
        out[chain] = t
    return out


def _check_chain(
    anchor: Any, entry: Any, trust: AnchorChainTrust, post: Post | None, timeout: float
) -> AnchorChainCheck:
    """One chain entry against every trusted address of its chain: the first that is not
    `wrong_sender` stands, since a record has one sender."""
    chain, status = entry["chain"], entry["status"]
    last = AnchorChainCheck(chain, status, "wrong_sender")
    for a in trust.addresses:
        v = check_anchor_on_chain(
            anchor,
            entry,
            rpc_url=trust.rpc_url,
            expected_anchor_address=a.address,
            from_=a.from_,
            until=a.until,
            post=post,
            timeout=timeout,
        )
        last = AnchorChainCheck(chain, status, v.result, v.block_time, v.block)
        if v.result != "wrong_sender":
            break
    return last


@dataclass(frozen=True)
class _Row:
    signature: SignatureResult
    kid: str | None
    payload_part: str | None
    proof: AnchorProofVerdict | None
    chains: tuple[AnchorChainCheck, ...]


def verify_receipt_anchors(
    receipt: Any,
    jwks: Any,
    *,
    expected_issuer: str | None = LEVYRAIL_ISSUER,
    chains: Mapping[str, AnchorChainTrust | None] | None = None,
    post: Post | None = None,
    timeout: float = 10.0,
) -> ReceiptAnchorsVerdict:
    """Checks a receipt's anchors per signature (ADR-023 §4.2). For each entry of `signatures[]`,
    it finds the entry's anchor by its `receipt_version` and `kid` labels and runs
    `verify_anchor_proof`. For an included proof, it runs `check_anchor_on_chain` on each chain of
    the entry that `chains` names (by CAIP-2 id), with the reader's own RPC and trusted addresses.

    A receipt out of form gives results, never an exception; arguments out of form raise TypeError.
    Pass the result to `verify_receipt_signatures` as `anchors` for the verdict of ADR-018 §6 with
    `key_revoked_anchored_before`. Raises ImportError without `levyrail[verify]`, as
    `verify_receipt` does."""
    trust = _trust_of(chains)
    raw_signatures, raw_anchors = _own(receipt, "signatures"), _own(receipt, "anchors")
    signatures = raw_signatures[:1000] if isinstance(raw_signatures, list) else []
    anchors = raw_anchors[:1000] if isinstance(raw_anchors, list) else []

    rows: list[_Row] = []
    for raw in signatures:
        jws = _own(raw, "jws")
        v = verify_receipt(
            jws if isinstance(jws, str) else "", jwks, expected_issuer=expected_issuer
        )
        version, kid = _own(raw, "receipt_version"), _own(raw, "kid")
        mine = [
            a
            for a in anchors
            if _same(_own(a, "receipt_version"), version) and _same(_own(a, "kid"), kid)
        ]
        proof: AnchorProofVerdict | None = None
        if len(mine) > 1:
            proof = AnchorProofVerdict("malformed")
        elif len(mine) == 1:
            proof = verify_anchor_proof(jws, mine[0])
        checks: list[AnchorChainCheck] = []
        if proof is not None and proof.result == "included":
            for c in mine[0]["chains"]:
                t = trust.get(c["chain"])
                checks.append(
                    AnchorChainCheck(c["chain"], c["status"], "not_checked")
                    if t is None
                    else _check_chain(mine[0], c, t, post, timeout)
                )
        # the payload bytes, as the JWS's payload part: base64url is canonical in a verified JWS
        part = jws.split(".")[1] if isinstance(jws, str) and v.kid is not None else None
        rows.append(_Row(v.result, v.kid, part, proof, tuple(checks)))

    out: list[SignatureAnchors] = []
    raised: list[bool] = []
    for index, row in enumerate(rows):
        # "existed by": the earliest anchored block over the signatures with the same payload bytes
        existed: AnchorChainCheck | None = None
        for other in rows:
            if row.payload_part is None or other.payload_part != row.payload_part:
                continue
            if other.signature not in _SIGNED:
                continue
            for c in other.chains:
                if (
                    c.result == "anchored"
                    and c.block_time is not None
                    and (
                        existed is None
                        or existed.block_time is None
                        or c.block_time < existed.block_time
                    )
                ):
                    existed = c
        untrusted = _untrusted_from(jwks, row.kid) if row.signature == "key_revoked" else None
        existed_ms = _rfc3339_ms(existed.block_time) if existed is not None else None
        before = existed_ms is not None and untrusted is not None and existed_ms < untrusted
        raised.append(before)
        out.append(
            SignatureAnchors(
                index,
                "key_revoked_anchored_before" if before else row.signature,
                row.proof,
                row.chains,
                existed.block_time if existed is not None else None,
                existed.chain if existed is not None else None,
            )
        )
    verdict = ReceiptAnchorsVerdict(tuple(out))
    _ISSUED[verdict] = (receipt, jwks, tuple(raised))
    return verdict
