"""verify_receipt_anchors and key_revoked_anchored_before (ADR-023 §4.2, §4.3, §9 item 4), the same
cases as packages/sdk-ts/test/anchor-receipt.test.ts: the shared vectors of
tests/contract/fixtures/receipt-anchors/verdicts.json (the on-chain result as an input), then the
whole path with real Merkle proofs and a fake JSON-RPC."""

from __future__ import annotations

import copy
import json
from calendar import timegm
from pathlib import Path
from time import strptime
from typing import Any

import pytest

from levyrail import (
    AnchorChainCheck,
    AnchorChainTrust,
    TrustedAnchorAddress,
    evm_anchor_data,
    inclusion_path,
    leaf_hash,
    tree_hash,
    verify_receipt_anchors,
    verify_receipt_signatures,
)
from levyrail._anchor import _parse_entry
from levyrail._receipt_verdict import _verdict_with

_FIXTURES = Path(__file__).resolve().parents[3] / "tests/contract/fixtures"
CASES: list[dict[str, Any]] = json.loads(
    (_FIXTURES / "receipt-anchors/verdicts.json").read_text("utf-8")
)["cases"]
JWKS: dict[str, Any] = json.loads((_FIXTURES / "signed-receipts/jws.json").read_text("utf-8"))[
    "jwks"
]
MAIN = JWKS["main"]
SIGNED = ("valid", "valid_key_retired", "key_revoked_anchored_before")


def by_name(name: str) -> dict[str, Any]:
    return copy.deepcopy(next(c for c in CASES if c["name"] == name))


@pytest.mark.parametrize("c", CASES, ids=[c["name"] for c in CASES])
def test_the_shared_vectors(c: dict[str, Any]) -> None:
    v = _verdict_with(c["receipt"], JWKS[c["jwks"]], c["expected_issuer"], tuple(c["raised"]))
    got: dict[str, Any] = {"result": v.result, "receipt_version": v.receipt_version}
    if v.signed_result is not None:
        got["signed_result"] = v.signed_result
    if v.fields is not None:
        got["fields"] = list(v.fields)
    if v.earlier_revoked is not None:
        got["earlier_revoked"] = v.earlier_revoked
    assert got == c["expected"]
    assert (v.payload is not None) == (v.result in (*SIGNED, "older_version_signed"))
    assert (v.earlier_revoked is not None) == (v.result in SIGNED)


ADDR = "0x" + "ab" * 20
OTHER_ADDR = "0x" + "aa" * 20
TX = "0x" + "cd" * 32
BLOCK_HASH = "0x" + "ef" * 32
BASE = "eip155:8453"


def salt(i: int) -> str:
    return f"{i + 1:02x}" * 32


def seconds(iso: str) -> int:
    return timegm(strptime(iso[:19], "%Y-%m-%dT%H:%M:%S"))


def anchored(receipt: dict[str, Any], which: list[int]) -> dict[str, Any]:
    """The receipt with an anchor entry for each listed signature, all in one tree on Base."""
    sigs = receipt["signatures"]
    # a signature's leaf is salt ‖ JWS (ADR-023 §2.1); the rest are dummy leaves
    leaves = [
        leaf_hash(bytes.fromhex(salt(i)) + sigs[i]["jws"].encode("ascii"))
        if i < len(sigs)
        else leaf_hash(f"dummy {i}".encode())
        for i in range(16)
    ]
    root = tree_hash(leaves).hex()
    anchors = [
        {
            "schema": "levyrail.receipt_anchor.v1",
            "receipt_version": sigs[i]["receipt_version"],
            "kid": sigs[i]["kid"],
            "period": "2026-12-05",
            "tree_size": 16,
            "leaf_index": i,
            "salt": salt(i),
            "path": [p.hex() for p in inclusion_path(i, leaves)],
            "root": root,
            "chains": [
                {
                    "chain": BASE,
                    "tx": TX,
                    "status": "anchored",
                    "block": "100",
                    "block_time": "2026-12-05T00:00:00.000Z",
                }
            ],
        }
        for i in which
    ]
    return {**receipt, "anchors": anchors}


def base_rpc(anchor: Any, block_time: str) -> Any:
    """A fake Base RPC whose record is the anchor's, sent by ADDR in a block at `block_time`."""
    entry = _parse_entry(anchor)
    assert entry is not None

    def post(_url: str, body: bytes, _timeout: float) -> tuple[int, bytes]:
        req = json.loads(body)
        results: dict[str, Any] = {
            "eth_chainId": "0x2105",
            "eth_getTransactionByHash": {
                "hash": TX,
                "from": ADDR,
                "to": ADDR,
                "value": "0x0",
                "input": evm_anchor_data(entry),
                "blockNumber": "0x64",
                "blockHash": BLOCK_HASH,
            },
            "eth_getTransactionReceipt": {
                "status": "0x1",
                "transactionHash": TX,
                "blockHash": BLOCK_HASH,
                "blockNumber": "0x64",
            },
        }
        if req["method"] == "eth_getBlockByNumber":
            result: Any = (
                {"number": "0x70"}
                if req["params"][0] == "finalized"
                else {"number": "0x64", "hash": BLOCK_HASH, "timestamp": hex(seconds(block_time))}
            )
        else:
            result = results.get(req["method"])
        return 200, json.dumps({"jsonrpc": "2.0", "id": req["id"], "result": result}).encode()

    return post


def trust(addresses: list[TrustedAnchorAddress] | None = None) -> dict[str, AnchorChainTrust]:
    return {
        BASE: AnchorChainTrust(
            "https://rpc.example",
            addresses or [TrustedAnchorAddress(ADDR, "2026-12-01T00:00:00Z")],
        )
    }


REVOKED = by_name("a revoked key anchored before untrusted_from")["receipt"]


def test_it_raises_a_revoked_key_anchored_before_untrusted_from() -> None:
    receipt = anchored(REVOKED, [0])
    post = base_rpc(receipt["anchors"][0], "2026-12-05T12:00:00Z")
    a = verify_receipt_anchors(receipt, MAIN, chains=trust(), post=post)
    assert len(a.signatures) == 1
    s = a.signatures[0]
    assert s.proof is not None and s.proof.result == "included"
    assert s.chains == (
        AnchorChainCheck(BASE, "anchored", "anchored", "2026-12-05T12:00:00.000Z", "100"),
    )
    assert (s.signature, s.existed_by, s.existed_by_chain) == (
        "key_revoked_anchored_before",
        "2026-12-05T12:00:00.000Z",
        BASE,
    )
    v = verify_receipt_signatures(receipt, MAIN, anchors=a)
    assert (v.result, v.receipt_version, v.payload is not None) == (
        "key_revoked_anchored_before",
        1,
        True,
    )
    # without the anchors, the same receipt stays key_revoked
    assert verify_receipt_signatures(receipt, MAIN).result == "key_revoked"


@pytest.mark.parametrize(
    ("at", "shown"),
    [
        ("2026-12-15T00:00:00Z", "2026-12-15T00:00:00.000Z"),
        ("2026-12-10T00:00:00Z", "2026-12-10T00:00:00.000Z"),
    ],
)
def test_not_between_untrusted_from_and_revoked_at_or_at_untrusted_from(
    at: str, shown: str
) -> None:
    # the test JWKS: untrusted_from 2026-12-10, revoked_at 2026-12-20
    receipt = anchored(REVOKED, [0])
    a = verify_receipt_anchors(
        receipt, MAIN, chains=trust(), post=base_rpc(receipt["anchors"][0], at)
    )
    assert (a.signatures[0].signature, a.signatures[0].existed_by) == ("key_revoked", shown)
    assert verify_receipt_signatures(receipt, MAIN, anchors=a).result == "key_revoked"


def test_chains_alone_never_count() -> None:
    receipt = anchored(REVOKED, [0])
    a = verify_receipt_anchors(receipt, MAIN)
    assert a.signatures[0].chains == (AnchorChainCheck(BASE, "anchored", "not_checked"),)
    assert (a.signatures[0].signature, a.signatures[0].existed_by) == ("key_revoked", None)


def test_each_trusted_address_until_one_is_the_sender() -> None:
    receipt = anchored(REVOKED, [0])
    post = base_rpc(receipt["anchors"][0], "2026-12-05T00:00:00Z")
    two = [
        TrustedAnchorAddress(OTHER_ADDR, "2026-12-01T00:00:00Z"),
        TrustedAnchorAddress(ADDR, "2026-12-01T00:00:00Z"),
    ]
    got = verify_receipt_anchors(receipt, MAIN, chains=trust(two), post=post)
    assert got.signatures[0].chains[0].result == "anchored"
    none = [TrustedAnchorAddress(OTHER_ADDR, "2026-12-01T00:00:00Z")]
    got = verify_receipt_anchors(receipt, MAIN, chains=trust(none), post=post)
    assert got.signatures[0].chains[0].result == "wrong_sender"


def test_it_reads_only_the_callers_rpc(monkeypatch: pytest.MonkeyPatch) -> None:
    """Never the anchor-addresses document, nor a URL or address the receipt names."""
    well_known = "https://api.levyrail.test/.well-known/levyrail-anchor-addresses.json"
    base = anchored(REVOKED, [0])
    first = base["anchors"][0]
    # hints a hostile receipt could carry; none of them may be read or trusted
    receipt = {**base, "anchor_addresses_url": well_known, "anchor_address": ADDR}
    seen: list[tuple[str, str]] = []
    rpc = base_rpc(first, "2026-12-05T12:00:00Z")

    def spy(url: str, body: bytes, timeout: float) -> tuple[int, bytes]:
        seen.append((url, json.loads(body)["jsonrpc"]))
        return rpc(url, body, timeout)

    def no_network(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("the default transport was used")

    monkeypatch.setattr("levyrail._anchor_onchain._urllib_post", no_network)
    # the trusted address comes only from the options: the receipt naming ADDR changes nothing
    other = trust([TrustedAnchorAddress(OTHER_ADDR, "2026-12-01T00:00:00Z")])
    a = verify_receipt_anchors(receipt, MAIN, chains=other, post=spy)
    assert a.signatures[0].chains[0].result == "wrong_sender"
    b = verify_receipt_anchors(receipt, MAIN, chains=trust(), post=spy)
    assert b.signatures[0].chains[0].result == "anchored"
    assert seen and set(seen) == {("https://rpc.example", "2.0")}
    before = len(seen)
    # an entry naming its own RPC or addresses is out of form: nothing is read for it
    hostile = {
        **receipt,
        "anchors": [
            {**first, "chains": [{**c, "rpc_url": well_known} for c in first["chains"]]},
            {**first, "anchor_addresses": well_known},
        ],
    }
    h = verify_receipt_anchors(hostile, MAIN, chains=trust(), post=spy)
    assert [(x.chains, x.existed_by) for x in h.signatures] == [((), None)]
    # without chains in the options nothing is read, even with a post given
    verify_receipt_anchors(receipt, MAIN, post=spy)
    verify_receipt_anchors(receipt, MAIN)
    assert len(seen) == before


def test_existed_by_is_shared_by_equal_payloads_that_checked_out() -> None:
    # entry 0 by the revoked key, entry 1 by the active key, same payload; only entry 1 anchored
    both = by_name("valid beside revoked anchored: valid")["receipt"]
    receipt = anchored(both, [1])
    post = base_rpc(receipt["anchors"][0], "2026-12-05T00:00:00Z")
    a = verify_receipt_anchors(receipt, MAIN, chains=trust(), post=post)
    assert [
        (s.signature, s.proof.result if s.proof else None, s.existed_by) for s in a.signatures
    ] == [
        ("key_revoked_anchored_before", None, "2026-12-05T00:00:00.000Z"),
        ("valid", "included", "2026-12-05T00:00:00.000Z"),
    ]
    # a JWS with a broken signature over the same payload lends nothing
    sigs = both["signatures"]
    jws = sigs[1]["jws"]
    broken = jws[:-1] + ("B" if jws[-1] == "A" else "A")
    forged = anchored({**both, "signatures": [sigs[0], {**sigs[1], "jws": broken}]}, [1])
    post = base_rpc(forged["anchors"][0], "2026-12-05T00:00:00Z")
    g = verify_receipt_anchors(forged, MAIN, chains=trust(), post=post)
    assert [(s.signature, s.existed_by) for s in g.signatures] == [
        ("key_revoked", None),
        ("invalid_signature", None),
    ]


@pytest.mark.parametrize(
    "receipt", [None, 7, {}, {"signatures": "x"}, {"signatures": [None], "anchors": "x"}]
)
def test_a_receipt_out_of_form_gives_results(receipt: Any) -> None:
    for s in verify_receipt_anchors(receipt, MAIN).signatures:
        assert (s.signature, s.proof, s.chains, s.existed_by) == ("malformed", None, (), None)


def test_two_anchors_for_one_signature_are_malformed() -> None:
    receipt = anchored(REVOKED, [0])
    twice = {**receipt, "anchors": receipt["anchors"] * 2}
    proof = verify_receipt_anchors(twice, MAIN).signatures[0].proof
    assert proof is not None and proof.result == "malformed"


def test_anchors_must_be_its_own_result_for_this_receipt_and_jwks() -> None:
    receipt = anchored(REVOKED, [0])
    a = verify_receipt_anchors(receipt, MAIN)
    for r, j, anchors in [
        (receipt, MAIN, copy.copy(a)),
        ({**receipt}, MAIN, a),
        (receipt, {**MAIN}, a),
        (receipt, MAIN, "x"),
    ]:
        with pytest.raises(TypeError):
            verify_receipt_signatures(r, j, anchors=anchors)  # type: ignore[arg-type]


@pytest.mark.parametrize(
    "chains",
    [7, {BASE: AnchorChainTrust("https://r", [])}, {BASE: "x"}],
)
def test_chains_out_of_form_raise(chains: Any) -> None:
    with pytest.raises(TypeError):
        verify_receipt_anchors(anchored(REVOKED, [0]), MAIN, chains=chains)
