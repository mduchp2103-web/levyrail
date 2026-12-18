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


def base_rpc(anchor: Any, block_time: str, tx: str = TX) -> Any:
    """A fake Base RPC whose record is the anchor's, sent by ADDR in a block at `block_time`."""
    entry = _parse_entry(anchor)
    assert entry is not None

    def post(_url: str, body: bytes, _timeout: float) -> tuple[int, bytes]:
        req = json.loads(body)
        results: dict[str, Any] = {
            "eth_chainId": "0x2105",
            "eth_getTransactionByHash": {
                "hash": tx,
                "from": ADDR,
                "to": ADDR,
                "value": "0x0",
                "input": evm_anchor_data(entry),
                "blockNumber": "0x64",
                "blockHash": BLOCK_HASH,
            },
            "eth_getTransactionReceipt": {
                "status": "0x1",
                "transactionHash": tx,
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


def trust(
    addresses: list[TrustedAnchorAddress] | None = None, rpc_url: str = "https://rpc.example"
) -> dict[str, AnchorChainTrust]:
    return {
        BASE: AnchorChainTrust(
            rpc_url,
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
    # the first that is not wrong_sender stands: a later address never overwrites it (review S5)
    got = verify_receipt_anchors(receipt, MAIN, chains=trust(two[::-1]), post=post)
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
        got: tuple[int, bytes] = rpc(url, body, timeout)
        return got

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
    # each alone: two entries with the same labels would be malformed for that reason only
    for entry in (
        {**first, "chains": [{**c, "rpc_url": well_known} for c in first["chains"]]},
        {**first, "anchor_addresses": well_known},
    ):
        h = verify_receipt_anchors({**receipt, "anchors": [entry]}, MAIN, chains=trust(), post=spy)
        assert [
            (x.proof.result if x.proof else None, x.chains, x.existed_by) for x in h.signatures
        ] == [("malformed", (), None)], sorted(entry)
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


def _revoke(jwks: dict[str, Any], kid: str, **over: Any) -> dict[str, Any]:
    keys = [({**k, **over} if k["kid"] == kid else k) for k in jwks["keys"]]
    return {**jwks, "keys": keys}


def test_a_revoked_key_lends_its_anchor_only_from_before_its_own_untrusted_from() -> None:
    """Review B1: entry 0 by the revoked key (untrusted_from 12-10), entry 1 by a second key revoked
    here with untrusted_from 12-01; only entry 1 is anchored. At 12-05 its holder could have made
    those bytes, so entry 0 is not raised by that anchor; at 11-30 it is."""
    both = by_name("valid beside revoked anchored: valid")["receipt"]
    second = both["signatures"][1]["kid"]
    jwks = _revoke(
        MAIN,
        second,
        status="revoked",
        untrusted_from="2026-12-01T00:00:00.000Z",
        revoked_at="2026-12-20T00:00:00.000Z",
    )
    receipt = anchored(both, [1])
    early_trust = trust([TrustedAnchorAddress(ADDR, "2026-11-01T00:00:00Z")])

    def at(t: str) -> Any:
        post = base_rpc(receipt["anchors"][0], t)
        return verify_receipt_anchors(receipt, jwks, chains=early_trust, post=post)

    late = at("2026-12-05T00:00:00Z")
    assert [(s.signature, s.existed_by) for s in late.signatures] == [
        ("key_revoked", "2026-12-05T00:00:00.000Z"),
        ("key_revoked", "2026-12-05T00:00:00.000Z"),
    ]
    assert verify_receipt_signatures(receipt, jwks, anchors=late).result == "key_revoked"
    early = at("2026-11-30T00:00:00Z")
    assert [(s.signature, s.existed_by) for s in early.signatures] == [
        ("key_revoked_anchored_before", "2026-11-30T00:00:00.000Z"),
        ("key_revoked_anchored_before", "2026-11-30T00:00:00.000Z"),
    ]


def _patched(good: Any, patch: Any) -> Any:
    def post(url: str, body: bytes, timeout: float) -> tuple[int, bytes]:
        req = json.loads(body)
        _status, raw = good(url, body, timeout)
        result = patch(req["method"], json.loads(raw)["result"])
        return 200, json.dumps({"jsonrpc": "2.0", "id": req["id"], "result": result}).encode()

    return post


def test_fails_closed_on_every_answer_that_is_not_a_final_matching_record() -> None:
    receipt = anchored(REVOKED, [0])
    good = base_rpc(receipt["anchors"][0], "2026-12-05T00:00:00Z")

    def tx(**over: Any) -> Any:
        return _patched(good, lambda m, r: {**r, **over} if m == "eth_getTransactionByHash" else r)

    cases: list[tuple[str, Any, str]] = [
        ("HTTP 500", lambda *_a: (500, b""), "source_error"),
        ("a broken answer", _patched(good, lambda _m, _r: "0xnot"), "source_error"),
        (
            "not final yet",
            _patched(
                good,
                lambda m, r: (
                    {"number": "0x10"}
                    if m == "eth_getBlockByNumber" and r == {"number": "0x70"}
                    else r
                ),
            ),
            "not_final",
        ),
        (
            "a failed transaction",
            _patched(
                good, lambda m, r: {**r, "status": "0x0"} if m == "eth_getTransactionReceipt" else r
            ),
            "failed_tx",
        ),
        ("another record", tx(input="0x4c524131" + "00" * 40), "wrong_data"),
        ("another sender", tx(**{"from": OTHER_ADDR}), "wrong_sender"),
    ]
    for name, post, result in cases:
        a = verify_receipt_anchors(receipt, MAIN, chains=trust(), post=post)
        s = a.signatures[0]
        assert (s.chains[0].result, s.signature, s.existed_by) == (result, "key_revoked", None), (
            name
        )
        assert verify_receipt_signatures(receipt, MAIN, anchors=a).result == "key_revoked", name


@pytest.mark.parametrize(
    "untrusted", ["absent", None, "2026-12-10", "not a time", 7, "2026-12-21T00:00:00Z"]
)
def test_no_raise_without_a_usable_untrusted_from(untrusted: Any) -> None:
    # the last: later than the key's revoked_at (2026-12-20), which ADR-018a never allows
    receipt = anchored(REVOKED, [0])
    post = base_rpc(receipt["anchors"][0], "2026-12-05T00:00:00Z")
    kid = REVOKED["signatures"][0]["kid"]
    keys = []
    for k in MAIN["keys"]:
        if k["kid"] == kid:
            k = {n: x for n, x in k.items() if n != "untrusted_from"}
            if untrusted != "absent":
                k["untrusted_from"] = untrusted
        keys.append(k)
    a = verify_receipt_anchors(receipt, {**MAIN, "keys": keys}, chains=trust(), post=post)
    assert (a.signatures[0].signature, a.signatures[0].existed_by) == (
        "key_revoked",
        "2026-12-05T00:00:00.000Z",
    )


@pytest.mark.parametrize(
    ("at", "result"),
    [
        ("2026-12-03T00:00:00Z", "anchored"),
        ("2026-12-05T23:59:59Z", "anchored"),
        ("2026-12-06T00:00:00Z", "wrong_sender"),
        ("2026-12-02T23:59:59Z", "wrong_sender"),
    ],
)
def test_a_trusted_window_is_from_inclusive_until_exclusive(at: str, result: str) -> None:
    receipt = anchored(REVOKED, [0])
    window = [TrustedAnchorAddress(ADDR, "2026-12-03T00:00:00Z", "2026-12-06T00:00:00Z")]
    post = base_rpc(receipt["anchors"][0], at)
    a = verify_receipt_anchors(receipt, MAIN, chains=trust(window), post=post)
    raised = "key_revoked_anchored_before" if result == "anchored" else "key_revoked"
    assert (a.signatures[0].chains[0].result, a.signatures[0].signature) == (result, raised)


def test_the_earliest_of_two_anchors_wins_and_a_failing_one_is_skipped() -> None:
    both = by_name("valid beside revoked anchored: valid")["receipt"]
    made = anchored(both, [0, 1])
    a0, first1 = made["anchors"]
    tx1 = "0x" + "ce" * 32
    # another period: another record on chain (the same tree, so the proof still holds)
    a1 = {**first1, "period": "2026-12-03", "chains": [{**c, "tx": tx1} for c in first1["chains"]]}
    receipt = {**made, "anchors": [a0, a1]}

    def rpc(fail: str | None) -> Any:
        # the calls of one check run in turn: a call naming no transaction is the last one's
        current = [TX]

        def post(url: str, body: bytes, timeout: float) -> tuple[int, bytes]:
            params = json.loads(body)["params"]
            if tx1 in params:
                current[0] = tx1
            elif TX in params:
                current[0] = TX
            if current[0] == fail:
                return 500, b""
            # the second check's eth_chainId is served under the first's transaction: harmless here
            one = (
                base_rpc(a1, "2026-12-04T00:00:00Z", tx1)
                if current[0] == tx1
                else base_rpc(a0, "2026-12-08T00:00:00Z")
            )
            got: tuple[int, bytes] = one(url, body, timeout)
            return got

        return post

    got = verify_receipt_anchors(receipt, MAIN, chains=trust(), post=rpc(None))
    assert [(s.signature, s.existed_by) for s in got.signatures] == [
        ("key_revoked_anchored_before", "2026-12-04T00:00:00.000Z"),
        ("valid", "2026-12-04T00:00:00.000Z"),
    ]
    got = verify_receipt_anchors(receipt, MAIN, chains=trust(), post=rpc(tx1))
    assert [(s.signature, s.existed_by, s.chains[0].result) for s in got.signatures] == [
        ("key_revoked_anchored_before", "2026-12-08T00:00:00.000Z", "anchored"),
        ("valid", "2026-12-08T00:00:00.000Z", "source_error"),
    ]


@pytest.mark.parametrize(
    ("name", "address", "rpc_url"),
    [
        ("a from that is no time", TrustedAnchorAddress(ADDR, "soon"), "https://rpc.example"),
        (
            "an until that is no time",
            TrustedAnchorAddress(ADDR, "2026-12-01T00:00:00Z", "later"),
            "https://rpc.example",
        ),
        (
            "a Solana address on Base",
            TrustedAnchorAddress(
                "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", "2026-12-01T00:00:00Z"
            ),
            "https://rpc.example",
        ),
        (
            "plain http to another host",
            TrustedAnchorAddress(ADDR, "2026-12-01T00:00:00Z"),
            "http://rpc.example",
        ),
    ],
)
def test_trust_out_of_form_raises_before_any_read(
    name: str, address: TrustedAnchorAddress, rpc_url: str
) -> None:
    """Review S5: even for a receipt without anchors."""
    calls: list[bytes] = []

    def post(_url: str, body: bytes, _timeout: float) -> tuple[int, bytes]:
        calls.append(body)
        raise AssertionError("no read expected")

    ok = TrustedAnchorAddress(ADDR, "2026-12-01T00:00:00Z")
    with pytest.raises(TypeError):
        verify_receipt_anchors({}, MAIN, chains=trust([ok, address], rpc_url), post=post)
    assert calls == [], name


def test_reads_an_address_again_for_each_of_its_windows() -> None:
    """Delta review 1."""
    receipt = anchored(REVOKED, [0])
    post = base_rpc(receipt["anchors"][0], "2026-12-05T00:00:00Z")
    windows = [
        TrustedAnchorAddress(ADDR, "2026-11-01T00:00:00Z", "2026-11-10T00:00:00Z"),
        TrustedAnchorAddress(ADDR, "2026-12-01T00:00:00Z"),
    ]
    a = verify_receipt_anchors(receipt, MAIN, chains=trust(windows), post=post)
    s = a.signatures[0]
    assert (s.chains[0].result, s.signature) == ("anchored", "key_revoked_anchored_before")


def test_no_raise_for_untrusted_from_without_revoked_at() -> None:
    """Delta review 4."""
    receipt = anchored(REVOKED, [0])
    post = base_rpc(receipt["anchors"][0], "2026-12-05T00:00:00Z")
    kid = REVOKED["signatures"][0]["kid"]
    keys = [
        {n: x for n, x in k.items() if n != "revoked_at"} if k["kid"] == kid else k
        for k in MAIN["keys"]
    ]
    a = verify_receipt_anchors(receipt, {**MAIN, "keys": keys}, chains=trust(), post=post)
    assert a.signatures[0].signature == "key_revoked"


def test_reads_only_for_signatures_that_checked_out_once_per_record() -> None:
    """Review S4."""
    both = by_name("valid beside revoked anchored: valid")["receipt"]
    receipt = anchored(both, [0, 1])
    good = base_rpc(receipt["anchors"][0], "2026-12-05T00:00:00Z")
    methods: list[str] = []

    def counted(url: str, body: bytes, timeout: float) -> tuple[int, bytes]:
        methods.append(json.loads(body)["method"])
        got: tuple[int, bytes] = good(url, body, timeout)
        return got

    a = verify_receipt_anchors(receipt, MAIN, chains=trust(), post=counted)
    assert [s.chains[0].result for s in a.signatures] == ["anchored", "anchored"]
    assert methods.count("eth_getTransactionByHash") == 1
    methods.clear()
    sigs = both["signatures"]
    jws = sigs[1]["jws"]
    broken = jws[:-1] + ("B" if jws[-1] == "A" else "A")
    forged = anchored({**both, "signatures": [{**sigs[1], "jws": broken}]}, [0])
    g = verify_receipt_anchors(forged, MAIN, chains=trust(), post=counted)
    s = g.signatures[0]
    assert (s.signature, s.proof.result if s.proof else None, s.chains) == (
        "invalid_signature",
        "included",
        (),
    )
    assert methods == []


def test_an_anchor_over_another_payload_raises_nothing() -> None:
    """Python review S1: v2 is valid over another payload and anchored; v1 stays key_revoked."""
    receipt = anchored(by_name("v1 by a revoked key anchored, v2 valid")["receipt"], [1])
    post = base_rpc(receipt["anchors"][0], "2026-12-05T00:00:00Z")
    a = verify_receipt_anchors(receipt, MAIN, chains=trust(), post=post)
    assert (a.signatures[0].signature, a.signatures[0].existed_by) == ("key_revoked", None)
    assert a.signatures[1].chains[0].result == "anchored"


def test_a_proof_not_included_is_never_read() -> None:
    """Python review S2."""
    receipt = anchored(REVOKED, [0])
    bad = {**receipt["anchors"][0], "salt": "ff" * 32}
    good = base_rpc(receipt["anchors"][0], "2026-12-05T00:00:00Z")
    calls: list[bytes] = []

    def counted(url: str, body: bytes, timeout: float) -> tuple[int, bytes]:
        calls.append(body)
        got: tuple[int, bytes] = good(url, body, timeout)
        return got

    a = verify_receipt_anchors({**receipt, "anchors": [bad]}, MAIN, chains=trust(), post=counted)
    s = a.signatures[0]
    assert (s.proof.result if s.proof else None, s.chains, s.signature) == (
        "not_included",
        (),
        "key_revoked",
    )
    assert calls == []


def test_both_strict_boundaries_across_signatures() -> None:
    """Python review S3: a block exactly at an untrusted_from neither raises nor lends."""
    both = by_name("valid beside revoked anchored: valid")["receipt"]
    receipt = anchored(both, [1])
    early = trust([TrustedAnchorAddress(ADDR, "2026-11-01T00:00:00Z")])
    # a valid lender at exactly the revoked row's untrusted_from (2026-12-10)
    post = base_rpc(receipt["anchors"][0], "2026-12-10T00:00:00Z")
    a = verify_receipt_anchors(receipt, MAIN, chains=early, post=post)
    assert a.signatures[0].signature == "key_revoked"
    # a revoked lender at exactly its own untrusted_from (2026-12-01)
    jwks = _revoke(
        MAIN,
        both["signatures"][1]["kid"],
        status="revoked",
        untrusted_from="2026-12-01T00:00:00.000Z",
        revoked_at="2026-12-20T00:00:00.000Z",
    )
    post = base_rpc(receipt["anchors"][0], "2026-12-01T00:00:00Z")
    a = verify_receipt_anchors(receipt, jwks, chains=early, post=post)
    assert [s.signature for s in a.signatures] == ["key_revoked", "key_revoked"]


def test_another_record_under_the_same_transaction_is_read_again() -> None:
    """Python review S4: the record's parts are in the read cache key."""
    both = by_name("valid beside revoked anchored: valid")["receipt"]
    made = anchored(both, [0, 1])
    a0, first1 = made["anchors"]
    a1 = {**first1, "period": "2026-12-03"}
    receipt = {**made, "anchors": [a0, a1]}
    good = base_rpc(a0, "2026-12-05T00:00:00Z")
    methods: list[str] = []

    def counted(url: str, body: bytes, timeout: float) -> tuple[int, bytes]:
        methods.append(json.loads(body)["method"])
        got: tuple[int, bytes] = good(url, body, timeout)
        return got

    a = verify_receipt_anchors(receipt, MAIN, chains=trust(), post=counted)
    assert [s.chains[0].result for s in a.signatures] == ["anchored", "wrong_data"]
    assert methods.count("eth_getTransactionByHash") == 2


@pytest.mark.parametrize(
    "windows",
    [
        # differ only in until
        [
            TrustedAnchorAddress(ADDR, "2026-12-01T00:00:00Z", "2026-12-03T00:00:00Z"),
            TrustedAnchorAddress(ADDR, "2026-12-01T00:00:00Z"),
        ],
        # differ only in from
        [
            TrustedAnchorAddress(ADDR, "2026-12-06T00:00:00Z"),
            TrustedAnchorAddress(ADDR, "2026-12-01T00:00:00Z"),
        ],
    ],
)
def test_each_window_part_is_in_the_read_cache_key(windows: list[TrustedAnchorAddress]) -> None:
    """Python review S4."""
    receipt = anchored(REVOKED, [0])
    post = base_rpc(receipt["anchors"][0], "2026-12-05T00:00:00Z")
    a = verify_receipt_anchors(receipt, MAIN, chains=trust(windows), post=post)
    assert a.signatures[0].chains[0].result == "anchored"


@pytest.mark.parametrize(
    "chains",
    [
        {
            8453: AnchorChainTrust(
                "https://rpc.example", [TrustedAnchorAddress(ADDR, "2026-12-01T00:00:00Z")]
            )
        },
        {
            BASE: AnchorChainTrust(
                "https://rpc.example",
                [{"address": ADDR, "from_": "2026-12-01T00:00:00Z"}],  # type: ignore[list-item]
            )
        },
        {BASE: AnchorChainTrust("https://rpc.example", [None])},  # type: ignore[list-item]
    ],
)
def test_trust_of_the_wrong_type_raises_type_error(chains: Any) -> None:
    """Python review S6: TypeError, as documented, never AttributeError."""
    with pytest.raises(TypeError):
        verify_receipt_anchors({}, MAIN, chains=chains, post=lambda *_a: (500, b""))


def test_another_tree_under_the_same_transaction_is_read_again() -> None:
    """Python review S4: same chain, transaction, period and size, another root."""
    both = by_name("valid beside revoked anchored: valid")["receipt"]
    made = anchored(both, [0])
    sigs = both["signatures"]
    # entry 1 in a tree of the same size whose filler leaves differ: another root
    leaves = [
        leaf_hash(bytes.fromhex(salt(i)) + sigs[i]["jws"].encode("ascii"))
        if i < len(sigs)
        else leaf_hash(f"other filler {i}".encode())
        for i in range(16)
    ]
    a1 = {
        **made["anchors"][0],
        "receipt_version": sigs[1]["receipt_version"],
        "kid": sigs[1]["kid"],
        "leaf_index": 1,
        "salt": salt(1),
        "path": [p.hex() for p in inclusion_path(1, leaves)],
        "root": tree_hash(leaves).hex(),
    }
    assert a1["root"] != made["anchors"][0]["root"]
    receipt = {**made, "anchors": [made["anchors"][0], a1]}
    post = base_rpc(made["anchors"][0], "2026-12-05T00:00:00Z")
    a = verify_receipt_anchors(receipt, MAIN, chains=trust(), post=post)
    assert [(s.proof.result if s.proof else None, s.chains[0].result) for s in a.signatures] == [
        ("included", "anchored"),
        ("included", "wrong_data"),
    ]


def test_the_same_record_under_another_transaction_is_read_again() -> None:
    """Python review S4: only the transaction differs; its read is its own."""
    both = by_name("valid beside revoked anchored: valid")["receipt"]
    made = anchored(both, [0, 1])
    a0, first1 = made["anchors"]
    tx1 = "0x" + "ce" * 32
    a1 = {**first1, "chains": [{**c, "tx": tx1} for c in first1["chains"]]}
    receipt = {**made, "anchors": [a0, a1]}
    # the RPC knows only TX: a read of tx1 cannot be anchored
    post = base_rpc(a0, "2026-12-05T00:00:00Z")
    a = verify_receipt_anchors(receipt, MAIN, chains=trust(), post=post)
    assert a.signatures[0].chains[0].result == "anchored"
    assert a.signatures[1].chains[0].result != "anchored"


def _key_of(jwks: dict[str, Any], kid: str) -> dict[str, Any]:
    key: dict[str, Any] = next(k for k in jwks["keys"] if k["kid"] == kid)
    return key


def _replace_jws(r: dict[str, Any], _j: dict[str, Any]) -> None:
    other = by_name("v1 by a revoked key, v2 by a revoked key anchored")["receipt"]
    r["signatures"][0] = {**r["signatures"][0], "jws": other["signatures"][1]["jws"]}


def _drop_anchors(r: dict[str, Any], _j: dict[str, Any]) -> None:
    r["anchors"] = []


def _move_untrusted_from(_r: dict[str, Any], j: dict[str, Any]) -> None:
    _key_of(j, REVOKED["signatures"][0]["kid"])["untrusted_from"] = "2026-11-01T00:00:00.000Z"


@pytest.mark.parametrize("change", [_move_untrusted_from, _replace_jws, _drop_anchors])
def test_stale_evidence_raises_nothing(change: Any) -> None:
    """Codex CX15-1664: the result is bound to the inputs at entry. Inputs changed after the
    check raise nothing; a change during the check, or during the verdict, is not read."""

    def fresh() -> tuple[dict[str, Any], dict[str, Any]]:
        return copy.deepcopy(anchored(REVOKED, [0])), copy.deepcopy(MAIN)

    receipt, jwks = fresh()
    post = base_rpc(receipt["anchors"][0], "2026-12-05T00:00:00Z")
    a = verify_receipt_anchors(receipt, jwks, chains=trust(), post=post)
    assert a.signatures[0].signature == "key_revoked_anchored_before"
    assert verify_receipt_signatures(receipt, jwks, anchors=a).result == (
        "key_revoked_anchored_before"
    )
    change(receipt, jwks)
    assert verify_receipt_signatures(receipt, jwks, anchors=a).result != (
        "key_revoked_anchored_before"
    )
    # during the check, between the reads
    receipt, jwks = fresh()
    done: list[bool] = []

    def mutating(url: str, body: bytes, timeout: float) -> tuple[int, bytes]:
        if not done:
            done.append(True)
            change(receipt, jwks)
        got: tuple[int, bytes] = post(url, body, timeout)
        return got

    a = verify_receipt_anchors(receipt, jwks, chains=trust(), post=mutating)
    assert done, "the change ran between the reads"
    # the result is the one for the inputs at entry: the change is not read
    u_receipt, u_jwks = fresh()
    untouched = verify_receipt_anchors(
        u_receipt,
        u_jwks,
        chains=trust(),
        post=base_rpc(u_receipt["anchors"][0], "2026-12-05T00:00:00Z"),
    )
    assert a.signatures == untouched.signatures
    # and the verdict on the changed inputs does not take it
    assert verify_receipt_signatures(receipt, jwks, anchors=a).result != (
        "key_revoked_anchored_before"
    )


@pytest.mark.parametrize("change", [_move_untrusted_from, _replace_jws, _drop_anchors])
def test_the_verdict_reads_its_copy_from_entry(
    change: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Codex CX15-1664: caller code that changes the inputs while the verdict runs (another
    thread, here a wrapped `verify_receipt`) is not read: the verdict is the one for the inputs
    at entry, never a mix of before and after."""
    import levyrail._receipt_verdict as rv
    from levyrail._verify_receipt import verify_receipt as real

    def fresh() -> tuple[dict[str, Any], dict[str, Any]]:
        return copy.deepcopy(anchored(REVOKED, [0])), copy.deepcopy(MAIN)

    u_receipt, u_jwks = fresh()
    post = base_rpc(u_receipt["anchors"][0], "2026-12-05T00:00:00Z")
    ua = verify_receipt_anchors(u_receipt, u_jwks, chains=trust(), post=post)
    untouched = verify_receipt_signatures(u_receipt, u_jwks, anchors=ua)
    assert untouched.result == "key_revoked_anchored_before"

    receipt, jwks = fresh()
    a = verify_receipt_anchors(receipt, jwks, chains=trust(), post=post)
    done: list[bool] = []

    def changing(*args: Any, **kwargs: Any) -> Any:
        if not done:
            done.append(True)
            change(receipt, jwks)
        return real(*args, **kwargs)

    monkeypatch.setattr(rv, "verify_receipt", changing)
    assert verify_receipt_signatures(receipt, jwks, anchors=a) == untouched
    assert done


class _Loud(dict):  # type: ignore[type-arg]
    """A mapping with its own methods: caller code the copy must not run."""

    def items(self) -> Any:
        raise AssertionError("caller code ran")


def test_subclasses_are_read_as_their_base_type_and_run_no_caller_code() -> None:
    receipt, jwks = copy.deepcopy(anchored(REVOKED, [0])), copy.deepcopy(MAIN)
    post = base_rpc(receipt["anchors"][0], "2026-12-05T00:00:00Z")
    a = verify_receipt_anchors(receipt, jwks, chains=trust(), post=post)
    plain = verify_receipt_signatures(receipt, jwks, anchors=a)
    assert plain.result == "key_revoked_anchored_before"
    odd = _Loud({**receipt, "signatures": [_Loud(receipt["signatures"][0])]})
    o = verify_receipt_anchors(odd, jwks, chains=trust(), post=post)
    assert o.signatures == a.signatures
    assert verify_receipt_signatures(odd, jwks, anchors=o) == plain


class _ClassProperty:
    """A value whose `__class__` runs caller code: the copy must not read it."""

    @property  # type: ignore[misc]
    def __class__(self) -> type:
        raise RuntimeError("caller code ran")


def test_the_copy_dispatches_on_the_actual_type() -> None:
    """Codex 4973959218: an unreadable value is never asked for its `__class__`."""
    receipt, jwks = copy.deepcopy(anchored(REVOKED, [0])), copy.deepcopy(MAIN)
    post = base_rpc(receipt["anchors"][0], "2026-12-05T00:00:00Z")
    a = verify_receipt_anchors(receipt, jwks, chains=trust(), post=post)
    plain = verify_receipt_signatures(receipt, jwks, anchors=a)
    odd = {**receipt, "extra": _ClassProperty()}
    o = verify_receipt_anchors(odd, jwks, chains=trust(), post=post)
    assert verify_receipt_signatures(odd, jwks, anchors=o) == plain
    assert verify_receipt_signatures({"extra": _ClassProperty()}, {}).result == "unsigned"


def test_inputs_that_cannot_be_copied_raise_nothing_and_never_throw() -> None:
    receipt, jwks = copy.deepcopy(anchored(REVOKED, [0])), copy.deepcopy(MAIN)
    post = base_rpc(receipt["anchors"][0], "2026-12-05T00:00:00Z")
    # outside what a raise rests on, an unreadable value changes nothing
    extra = {**receipt, "extra": {1, 2}}
    e = verify_receipt_anchors(extra, jwks, chains=trust(), post=post)
    assert verify_receipt_signatures(extra, jwks, anchors=e).result == (
        "key_revoked_anchored_before"
    )
    for r, j in [
        ({**receipt, "signatures": [{**receipt["signatures"][0], "x": {1}}]}, jwks),
        (receipt, {**jwks, "extra": {1, 2}}),
        ({**receipt, "anchors": [*receipt["anchors"], object()]}, jwks),
    ]:
        k = verify_receipt_anchors(r, j, chains=trust(), post=post)
        assert "key_revoked_anchored_before" not in [x.signature for x in k.signatures]
        assert verify_receipt_signatures(r, j, anchors=k).result != ("key_revoked_anchored_before")


def test_the_trusted_chains_are_read_once_at_entry() -> None:
    """Review S1: a caller changing its `chains` while a read is pending changes nothing."""
    receipt, jwks = copy.deepcopy(anchored(REVOKED, [0])), copy.deepcopy(MAIN)
    post = base_rpc(receipt["anchors"][0], "2026-12-05T00:00:00Z")
    untouched = verify_receipt_anchors(receipt, jwks, chains=trust(), post=post)
    assert untouched.signatures[0].signature == "key_revoked_anchored_before"
    other = TrustedAnchorAddress("0x" + "ab" * 20, "2026-12-01T00:00:00Z")
    for change in ("swap", "replace"):
        chains = trust()
        addresses = chains[BASE].addresses
        assert isinstance(addresses, list)
        urls: list[str] = []

        def changing(
            url: str,
            body: bytes,
            timeout: float,
            chains: dict[str, AnchorChainTrust] = chains,
            addresses: list[TrustedAnchorAddress] = addresses,
            urls: list[str] = urls,
            change: str = change,
        ) -> tuple[int, bytes]:
            urls.append(url)
            if change == "swap":
                chains[BASE] = AnchorChainTrust("https://other.example", [other])
            else:
                addresses[:] = [other]
            got: tuple[int, bytes] = post(url, body, timeout)
            return got

        a = verify_receipt_anchors(receipt, jwks, chains=chains, post=changing)
        assert a.signatures == untouched.signatures, change
        assert set(urls) == {"https://rpc.example"}, change


def test_inputs_without_a_json_form_raise_nothing_and_never_throw() -> None:
    receipt, jwks = copy.deepcopy(anchored(REVOKED, [0])), copy.deepcopy(MAIN)
    jwks["self"] = jwks
    post = base_rpc(receipt["anchors"][0], "2026-12-05T00:00:00Z")
    a = verify_receipt_anchors(receipt, jwks, chains=trust(), post=post)
    assert a.signatures[0].signature == "key_revoked"
    assert verify_receipt_signatures(receipt, jwks, anchors=a).result != (
        "key_revoked_anchored_before"
    )
