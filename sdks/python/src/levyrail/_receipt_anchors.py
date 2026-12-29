"""A receipt's anchors, per signature (ADR-023 §4.2 `verify_receipt_anchors`, §4.3): for each entry
of `signatures[]`, its anchor entry, the off-line proof, and the on-line check of each chain the
caller gives an RPC and trusted addresses for. It also gives each signature's "existed by" time and
the one result anchoring adds, `key_revoked_anchored_before`. The same steps, order and results as
packages/sdk-ts/src/anchor/receipt-anchors.ts. An anchor never turns an invalid signature into a
valid one, and `chains[]` from the receipt alone never counts."""

from __future__ import annotations

import json
import weakref
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal

from levyrail._anchor import AnchorProofVerdict, verify_anchor_proof
from levyrail._anchor_onchain import (
    AnchorChainResult,
    AnchorChainVerdict,
    Post,
    check_anchor_chain_options,
    check_anchor_on_chain,
)
from levyrail._rfc3339 import _rfc3339_ms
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
    addresses: list[TrustedAnchorAddress] | tuple[TrustedAnchorAddress, ...]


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
      `key_revoked_anchored_before` when an anchored block over equal payload bytes is strictly
      before the key's `untrusted_from` in the JWKS and came from a signature whose key was
      trusted at that block (ADR-023 §4.2 edges). Do not re-derive the raise from `existed_by`.
      The entry's labels and action are checked by
      `verify_receipt_signatures` (ADR-018 §6 step 2), not here.
    - `proof`: the proof of its anchor entry; None when the receipt has none for it.
    - `chains`: one check per chain of the entry, in its order; empty without an included proof.
    - `existed_by`: the earliest block time at which its payload bytes were anchored, read on
      chain by the reader, over every signature of the receipt with the same payload bytes whose
      own signature checked out (`valid`, `valid_key_retired`, `key_revoked`); None when none was.
      Beside an un-raised `key_revoked` it shows only that the bytes existed then, not that
      Levyrail made them: it may come from an anchor under a key already untrusted, so never
      compare it with `untrusted_from`.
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


#: The verdicts this library made: the receipt and JWKS each was made for, a snapshot of what
#: decides a raise (the receipt's `signatures` and `anchors`, the JWKS and the issuer), the raise.
_ISSUED: weakref.WeakKeyDictionary[
    ReceiptAnchorsVerdict, tuple[Any, Any, str | None, tuple[bool, ...]]
] = weakref.WeakKeyDictionary()

#: The results whose signature checked out: only their anchors say when Levyrail's bytes existed.
_SIGNED = frozenset(("valid", "valid_key_retired", "key_revoked"))


class _Absent:
    def __repr__(self) -> str:
        return "ABSENT"


_ABSENT: Any = _Absent()


class _Unreadable:
    """What a copy holds in place of a value it could not read as JSON data."""

    def __repr__(self) -> str:
        return "UNREADABLE"


_UNREADABLE: Any = _Unreadable()


class _Copier:
    """A private copy of a decoded JSON value, read once through the built-in types' own methods,
    so no caller code runs while copying (a subclass of `dict`, `list`, `str`, `int` or `float` is
    read as its base type). A cycle stays a cycle. A value of any other type, or deeper than 64,
    becomes `_UNREADABLE` and `complete` turns False: then nothing is raised."""

    def __init__(self) -> None:
        self.complete = True
        self._memo: dict[int, Any] = {}

    def copy(self, x: Any, depth: int = 0) -> Any:
        # dispatch on the actual type, never on the instance (`isinstance` would read a
        # `__class__` the value defines itself; Codex 4973959218)
        t = type(x)
        if x is None or x is _ABSENT or t is bool:
            return x
        if issubclass(t, str):
            return str.__getitem__(x, slice(None))
        if issubclass(t, int):
            return int.__int__(x)
        if issubclass(t, float):
            return float.__float__(x)
        if depth > 64 or not issubclass(t, (list, tuple, dict)):
            self.complete = False
            return _UNREADABLE
        if id(x) in self._memo:
            return self._memo[id(x)]
        if issubclass(t, list):
            items: list[Any] = []
            self._memo[id(x)] = items
            items.extend(self.copy(y, depth + 1) for y in list.__iter__(x))
            return items
        if issubclass(t, tuple):
            return tuple(self.copy(y, depth + 1) for y in tuple.__iter__(x))
        out: dict[Any, Any] = {}
        self._memo[id(x)] = out
        for k, v in dict.items(x):
            out[self.copy(k, depth + 1)] = self.copy(v, depth + 1)
        return out


@dataclass(frozen=True)
class FrozenInputs:
    """Internal. A private copy of what a check reads, taken once at entry: the receipt's
    `signatures` and `anchors`, and the JWKS. Every later step reads only this copy, so caller
    code that runs meanwhile (a `post` callback, another thread) cannot change what is checked
    (Codex CX15-1664). `complete` is False when a part could not be copied whole: then nothing is
    raised."""

    signatures: Any
    anchors: Any
    jwks: Any
    complete: bool


def _copy_whole(x: Any) -> tuple[Any, bool]:
    """A private copy of `x` and whether it is whole."""
    c = _Copier()
    try:
        return c.copy(x), c.complete
    except RecursionError:
        return _UNREADABLE, False


def frozen_inputs(receipt: Any, jwks: Any, complete: bool = True) -> FrozenInputs:
    """Internal. The copy of what a check reads; `receipt` and `jwks` may already be copies."""
    r, whole_r = _copy_whole(
        {"signatures": _own(receipt, "signatures"), "anchors": _own(receipt, "anchors")}
    )
    j, whole_j = _copy_whole(jwks)
    return FrozenInputs(
        r["signatures"] if isinstance(r, dict) else _UNREADABLE,
        r["anchors"] if isinstance(r, dict) else _UNREADABLE,
        j,
        complete and whole_r and whole_j,
    )


def _snapshot_of(inputs: FrozenInputs, issuer: str | None) -> str | None:
    """Canonical JSON (keys sorted) of the copied inputs a raise rests on; None when they are not
    complete or cannot be written (a value JSON has no form for), and then nothing is raised."""
    if not inputs.complete:
        return None
    try:
        return json.dumps(
            [inputs.signatures, inputs.anchors, inputs.jwks, issuer],
            sort_keys=True,
            default=lambda x: None if x is _ABSENT else _unwritable(x),
        )
    except (TypeError, ValueError, RecursionError):
        return None


def _unwritable(x: Any) -> Any:
    raise TypeError(f"{type(x).__name__} has no JSON form")


def anchored_before_of(
    anchors: Any,
    receipt: Any,
    jwks: Any,
    expected_issuer: str | None = LEVYRAIL_ISSUER,
    *,
    inputs: FrozenInputs,
) -> tuple[bool, ...]:
    """For `verify_receipt_signatures`: which entries of `signatures[]` are
    `key_revoked_anchored_before`. `anchors` must be what `verify_receipt_anchors` returned for this
    same receipt and JWKS object; anything else raises TypeError (the caller's error). `inputs` is
    the copy the verdict reads: if it differs from what the check read
    (the receipt's signatures or anchors, the JWKS or the issuer changed since), the evidence is
    stale and nothing is raised (Codex CX15-1664)."""
    made = _ISSUED.get(anchors) if isinstance(anchors, ReceiptAnchorsVerdict) else None
    if made is None or made[0] is not receipt or made[1] is not jwks:
        raise TypeError(
            "anchors is the result of verify_receipt_anchors for this same receipt and jwks"
        )
    now = _snapshot_of(inputs, expected_issuer)
    return made[3] if now is not None and now == made[2] else ()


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
    if len(matches) != 1:
        return None
    start = _rfc3339_ms(_own(matches[0], "untrusted_from"))
    # never later than revoked_at (ADR-018a), which must be there: a key that says otherwise, or
    # is revoked without one, is out of form and not raised
    at = _rfc3339_ms(_own(matches[0], "revoked_at"))
    return start if start is not None and at is not None and start <= at else None


def _trust_of(
    chains: Mapping[str, AnchorChainTrust | None] | None, post: Post | None, timeout: float
) -> dict[str, AnchorChainTrust]:
    """The caller's chains, every entry checked before any read (even for a receipt without
    anchors): an entry out of form raises TypeError, as `check_anchor_on_chain` would."""
    if chains is None:
        return {}
    if not isinstance(chains, Mapping):
        raise TypeError("chains is a mapping keyed by CAIP-2 id")
    out: dict[str, AnchorChainTrust] = {}
    for chain, t in chains.items():
        if not isinstance(chain, str):
            raise TypeError("chains is keyed by CAIP-2 id strings")
        if t is None:
            continue
        if not isinstance(t, AnchorChainTrust):
            raise TypeError("each chain is an AnchorChainTrust")
        # read once, into a private copy that the whole check uses: a caller changing its
        # `chains` while a read is pending cannot change which senders are trusted (review S1)
        rpc_url, addresses = t.rpc_url, t.addresses
        if not isinstance(addresses, (list, tuple)):
            raise TypeError("each chain is an AnchorChainTrust")
        addresses = tuple(addresses)
        if len(addresses) == 0:
            raise TypeError("each chain has at least one trusted address")
        fixed: list[TrustedAnchorAddress] = []
        for a in addresses:
            if not isinstance(a, TrustedAnchorAddress):
                raise TypeError("each trusted address is a TrustedAnchorAddress")
            one = TrustedAnchorAddress(a.address, a.from_, a.until)
            check_anchor_chain_options(
                chain,
                rpc_url=rpc_url,
                expected_anchor_address=one.address,
                from_=one.from_,
                until=one.until,
                post=post,
                timeout=timeout,
            )
            fixed.append(one)
        out[chain] = AnchorChainTrust(rpc_url, tuple(fixed))
    return out


def _check_chain(
    anchor: Any,
    entry: Any,
    trust: AnchorChainTrust,
    post: Post | None,
    timeout: float,
    cache: dict[str, AnchorChainVerdict],
) -> AnchorChainCheck:
    """One chain entry against every trusted address of its chain: the first that is not
    `wrong_sender` stands, since a record has one sender. One read per record and trusted
    address (with its window):
    entries naming the same record share it."""
    chain, status = entry["chain"], entry["status"]
    last = AnchorChainCheck(chain, status, "wrong_sender")
    for a in trust.addresses:
        key = json.dumps(
            [
                chain,
                entry.get("tx"),
                _own(anchor, "period"),
                _own(anchor, "tree_size"),
                _own(anchor, "root"),
                a.address,
                a.from_,
                a.until,
            ]
        )
        v = cache.get(key)
        if v is None:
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
            cache[key] = v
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
    trust = _trust_of(chains, post, timeout)
    # one private copy at entry; every step below reads it, never the caller's objects
    inputs = frozen_inputs(receipt, jwks)
    snapshot = _snapshot_of(inputs, expected_issuer)
    keys = inputs.jwks
    cache: dict[str, AnchorChainVerdict] = {}
    raw_signatures, raw_anchors = inputs.signatures, inputs.anchors
    signatures = raw_signatures[:1000] if isinstance(raw_signatures, list) else []
    anchors = raw_anchors[:1000] if isinstance(raw_anchors, list) else []

    rows: list[_Row] = []
    for raw in signatures:
        jws = _own(raw, "jws")
        v = verify_receipt(
            jws if isinstance(jws, str) else "", keys, expected_issuer=expected_issuer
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
        # only a signature that checked out has anchors worth reading: none other can lend or rise
        if proof is not None and proof.result == "included" and v.result in _SIGNED:
            for c in mine[0]["chains"]:
                t = trust.get(c["chain"])
                checks.append(
                    AnchorChainCheck(c["chain"], c["status"], "not_checked")
                    if t is None
                    else _check_chain(mine[0], c, t, post, timeout, cache)
                )
        # the payload bytes, as the JWS's payload part: base64url is canonical in a verified JWS
        part = jws.split(".")[1] if isinstance(jws, str) and v.kid is not None else None
        rows.append(_Row(v.result, v.kid, part, proof, tuple(checks)))

    out: list[SignatureAnchors] = []
    raised: list[bool] = []

    def lends(other: _Row, c: AnchorChainCheck) -> bool:
        """Whether `c`, an anchor of `other`'s entry, can raise a revoked key's signature over the
        same bytes: `other`'s key was trusted at that block. A revoked key lends only an anchor
        from before its own `untrusted_from`; from then on its holder may have made the bytes."""
        if other.signature != "key_revoked":
            return True
        start = _untrusted_from(keys, other.kid)
        at = _rfc3339_ms(c.block_time) if c.block_time is not None else None
        return start is not None and at is not None and at < start

    def earlier(c: AnchorChainCheck, than: AnchorChainCheck | None) -> bool:
        return c.block_time is not None and (
            than is None or than.block_time is None or c.block_time < than.block_time
        )

    for index, row in enumerate(rows):
        # "existed by": the earliest anchored block over the signatures with the same payload bytes
        # that checked out; `trusted` is the earliest of those whose own key was trusted then
        existed: AnchorChainCheck | None = None
        trusted: AnchorChainCheck | None = None
        for other in rows:
            if row.payload_part is None or other.payload_part != row.payload_part:
                continue
            if other.signature not in _SIGNED:
                continue
            for c in other.chains:
                if c.result != "anchored":
                    continue
                if earlier(c, existed):
                    existed = c
                if lends(other, c) and earlier(c, trusted):
                    trusted = c
        untrusted = _untrusted_from(keys, row.kid) if row.signature == "key_revoked" else None
        trusted_ms = _rfc3339_ms(trusted.block_time) if trusted is not None else None
        before = (
            snapshot is not None
            and trusted_ms is not None
            and untrusted is not None
            and trusted_ms < untrusted
        )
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
    _ISSUED[verdict] = (
        receipt,
        jwks,
        snapshot,
        tuple(raised),
    )
    return verdict
