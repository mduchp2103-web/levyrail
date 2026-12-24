"""check_anchor_on_chain (ADR-023 §4.2, §5.1, §9 item 3) against a fake JSON-RPC, the same cases
as packages/sdk-ts/test/anchor-onchain.test.ts: the 44-byte Base record and the Solana memo from a
known batch, and each result, `wrong_sender` for the right address outside its window included."""

from __future__ import annotations

import json
import time
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pytest

from levyrail import check_anchor_on_chain, evm_anchor_data, solana_anchor_memo
from levyrail._anchor import _parse_entry

_FIXTURE = (
    Path(__file__).resolve().parents[3] / "tests/contract/fixtures/receipt-anchors/anchors.json"
)
ANCHOR: dict[str, Any] = json.loads(_FIXTURE.read_text("utf-8"))["cases"][0]["anchor"]
_ENTRY = _parse_entry(ANCHOR)
assert _ENTRY is not None, "the first shared vector is not an anchor entry"
ENTRY = _ENTRY
ROOT = ENTRY.root

BASE = "eip155:8453"
SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"
SOLANA_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
ADDR = "0x" + "ab" * 20
SOL_ADDR = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T"
TX = "0x" + "cd" * 32
SIG = "5" * 87
BLOCK_HASH = "0x" + "ef" * 32
TIME = 1_797_000_000
TIME_ISO = datetime.fromtimestamp(TIME, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
FROM = "2026-12-01T00:00:00.000Z"
OTHER = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"

Handler = Callable[[str, list[Any]], Any]


class RpcFail(Exception):
    """A JSON-RPC error member the fake answers with."""

    def __init__(self, code: int) -> None:
        super().__init__(str(code))
        self.code = code


def fake_post(handler: Handler, calls: list[str] | None = None) -> Any:
    def post(_url: str, body: bytes, _timeout: float) -> tuple[int, bytes]:
        req = json.loads(body)
        if calls is not None:
            calls.append(req["method"])
        try:
            answer: dict[str, Any] = {"result": handler(req["method"], req["params"])}
        except RpcFail as e:
            answer = {"error": {"code": e.code, "message": "x"}}
        return 200, json.dumps({"jsonrpc": "2.0", "id": req["id"], **answer}).encode()

    return post


def test_the_record() -> None:
    data = evm_anchor_data(ENTRY)
    assert data == f"0x4c524131{20261216:08x}00000010{ROOT}"
    assert (len(data) - 2) // 2 == 44
    assert solana_anchor_memo(ENTRY) == f"LRA1:20261216:16:{ROOT}"


_MISSING = object()


def base(**over: Any) -> Handler:
    tx = {
        "hash": TX,
        "from": ADDR,
        "to": ADDR,
        "value": "0x0",
        "input": evm_anchor_data(ENTRY),
        "blockNumber": "0x64",
        "blockHash": BLOCK_HASH,
        **over.get("tx", {}),
    }

    def handler(method: str, params: list[Any]) -> Any:
        if method in over:
            return over[method]
        if method == "eth_chainId":
            return "0x2105"
        if method == "eth_getTransactionByHash":
            return tx
        if method == "eth_getTransactionReceipt":
            return {
                "status": "0x1",
                "transactionHash": TX,
                "blockHash": BLOCK_HASH,
                "blockNumber": tx["blockNumber"],
            }
        if method == "eth_getBlockByNumber":
            if params[0] == "finalized":
                return {"number": "0x70", "hash": "0x" + "11" * 32, "timestamp": "0x1"}
            return {"number": "0x64", "hash": BLOCK_HASH, "timestamp": hex(TIME)}
        raise RpcFail(-32601)

    return handler


BASE_ENTRY = {"chain": BASE, "tx": TX, "status": "anchored", "block": "100", "block_time": TIME_ISO}


def on_base(handler: Handler, **over: Any) -> str:
    opts: dict[str, Any] = {
        "rpc_url": "https://rpc.example",
        "expected_anchor_address": ADDR,
        "from_": FROM,
        "post": fake_post(handler),
        **over,
    }
    return check_anchor_on_chain(ANCHOR, BASE_ENTRY, **opts).result


def test_base_anchored() -> None:
    v = check_anchor_on_chain(
        ANCHOR,
        BASE_ENTRY,
        rpc_url="https://rpc.example",
        expected_anchor_address=ADDR,
        from_=FROM,
        post=fake_post(base()),
    )
    assert (v.result, v.block_time, v.block) == ("anchored", TIME_ISO, "100")
    # the address in another case is the same address
    assert on_base(base(), expected_anchor_address="0x" + "AB" * 20) == "anchored"


@pytest.mark.parametrize(
    ("over", "want"),
    [
        ({"eth_getTransactionByHash": None}, "not_found"),
        ({"tx": {"blockNumber": None, "blockHash": None}}, "not_final"),
        ({"eth_getTransactionReceipt": None}, "not_final"),
        ({"tx": {"blockNumber": "0x71"}}, "not_final"),
        ({"tx": {"from": "0x" + "aa" * 20, "to": "0x" + "aa" * 20}}, "wrong_sender"),
        ({"tx": {"to": "0x" + "aa" * 20}}, "wrong_data"),
        ({"tx": {"to": None}}, "wrong_data"),  # a contract creation
        ({"tx": {"to": _MISSING}}, "source_error"),
        ({"tx": {"to": 5}}, "source_error"),
        ({"tx": {"value": "0x1" + "0" * 64}}, "source_error"),  # past 256 bits
        ({"eth_chainId": "0x" + "f" * 4000}, "source_error"),
        ({"tx": {"value": "0x1"}}, "wrong_data"),
        ({"tx": {"input": evm_anchor_data(ENTRY)[:-2] + "00"}}, "wrong_data"),
        ({"tx": {"input": "0x4c524132" + evm_anchor_data(ENTRY)[10:]}}, "wrong_data"),
        ({"tx": {"input": evm_anchor_data(ENTRY) + "00"}}, "wrong_data"),
        (
            {
                "eth_getTransactionReceipt": {
                    "status": "0x0",
                    "transactionHash": TX,
                    "blockHash": BLOCK_HASH,
                    "blockNumber": "0x64",
                }
            },
            "failed_tx",
        ),
        ({"eth_chainId": "0x1"}, "source_error"),
        ({"tx": {"hash": "0x" + "00" * 32}}, "source_error"),
        ({"eth_getBlockByNumber": None}, "source_error"),
        # absent members are not null: no block number is not a quantity, no err is an error
        ({"tx": {"blockNumber": _MISSING}}, "source_error"),
    ],
)
def test_base_results(over: dict[str, Any], want: str) -> None:
    gone = {k for k, v in over.get("tx", {}).items() if v is _MISSING}
    if gone:
        handler = base()

        def without(m: str, p: list[Any]) -> Any:
            r = handler(m, p)
            if m == "eth_getTransactionByHash":
                r = {k: v for k, v in r.items() if k not in gone}
            return r

        assert on_base(without) == want
        return
    assert on_base(base(**over)) == want


def test_base_block_number_past_256_bits() -> None:
    # every answer agrees on the number: still out of shape, never a crash
    def at(number: str) -> Handler:
        inner = base(tx={"blockNumber": number})

        def handler(m: str, p: list[Any]) -> Any:
            if m == "eth_getBlockByNumber":
                if p[0] == "finalized":
                    return {"number": number, "hash": "0x" + "11" * 32, "timestamp": "0x1"}
                return {"number": number, "hash": BLOCK_HASH, "timestamp": hex(TIME)}
            return inner(m, p)

        return handler

    assert on_base(at("0x1" + "0" * 64)) == "source_error"
    assert on_base(at("0x" + "f" * 4000)) == "source_error"
    assert on_base(at("0x" + "f" * 64)) == "anchored"  # the largest 256-bit number


@pytest.mark.parametrize(
    "answer",
    [(200, "{}"), (200, None), ("200", b"{}"), (True, b"{}"), (200, 5)],
)
def test_a_transport_answer_out_of_shape_is_source_error(answer: Any) -> None:
    assert on_base(base(), post=lambda *_: answer) == "source_error"


def test_base_window() -> None:
    for w in (
        {"from_": "2026-12-12T00:00:00.000Z"},
        {"until": "2026-12-10T00:00:00.000Z"},
        {"until": TIME_ISO},
    ):
        assert on_base(base(), **w) == "wrong_sender"
    assert on_base(base(), from_=TIME_ISO, until="2026-12-12T00:00:00.000Z") == "anchored"


def test_window_forms() -> None:
    t = datetime.fromtimestamp(TIME, timezone.utc)
    local = f"{t:%Y-%m-%dT}{t.hour + 1:02d}:{t:%M:%S}.0009999+01:00"
    assert on_base(base(), from_=local) == "anchored"
    assert on_base(base(), from_="2026-12-11T23:59:59.999999-01:00") == "wrong_sender"
    for bad in (
        "2026-12-01",
        "Dec 1 2026",
        "2026-02-30T00:00:00Z",
        "2026-12-01T24:00:00Z",
        "2026-12-01T00:00:60Z",
        "2026-12-01t00:00:00z",
        "1969-12-31T23:59:59Z",
        "2026-12-01T00:00:00+24:00",
    ):
        with pytest.raises(TypeError):
            on_base(base(), from_=bad)


def test_block_hash_string_and_year_9999() -> None:
    as_list = base(
        eth_getTransactionReceipt={
            "status": "0x1",
            "transactionHash": TX,
            "blockHash": [BLOCK_HASH],
            "blockNumber": "0x64",
        }
    )
    # a block hash out of shape is the source's fault (source_error), never "not final yet"
    assert on_base(as_list) == "source_error"

    def late(ts: int) -> Handler:
        def handler(m: str, p: list[Any]) -> Any:
            if m == "eth_getBlockByNumber" and p[0] != "finalized":
                return {"number": "0x64", "hash": BLOCK_HASH, "timestamp": hex(ts)}
            return base()(m, p)

        return handler

    last = 253_402_300_799
    assert on_base(late(last)) == "anchored"
    assert on_base(late(last + 1)) == "source_error"


def test_reorg() -> None:
    def reorg(m: str, p: list[Any]) -> Any:
        if m == "eth_getBlockByNumber" and p[0] != "finalized":
            return {"number": "0x64", "hash": "0x" + "22" * 32, "timestamp": "0x1"}
        return base()(m, p)

    assert on_base(reorg) == "not_final"


def _raise(_url: str, _body: bytes, _timeout: float) -> tuple[int, bytes]:
    raise OSError("network")


@pytest.mark.parametrize(
    "post",
    [
        lambda *_: (500, b"x"),
        lambda *_: (200, b"not json"),
        lambda *_: (200, json.dumps({"jsonrpc": "2.0", "id": 99, "result": "0x2105"}).encode()),
        lambda *_: (200, json.dumps({"jsonrpc": "2.0", "id": 1}).encode()),
        lambda *_: (200, json.dumps({"jsonrpc": "2.0", "id": True, "result": "0x2105"}).encode()),
        lambda *_: (200, b'{"jsonrpc":"2.0","id":NaN,"result":"0x2105"}'),
        lambda *_: (200, b"[]"),
        _raise,
    ],
)
def test_source_error(post: Any) -> None:
    assert on_base(base(), post=post) == "source_error"


def _answers(edit: Callable[[dict[str, Any], bytes], bytes]) -> Any:
    """A post that answers every call as the fake does, then lets `edit` change the answer."""
    inner = fake_post(base())

    def post(url: str, body: bytes, timeout: float) -> tuple[int, bytes]:
        status, raw = inner(url, body, timeout)
        return status, edit(json.loads(body), raw)

    return post


def test_an_answer_with_the_wrong_id_is_refused_though_its_result_is_right() -> None:
    # Each method gets its own correct result; only the id is not the call's (C13 N1, #1565).
    def next_id(call: dict[str, Any], raw: bytes) -> bytes:
        return json.dumps({**json.loads(raw), "id": call["id"] + 1}).encode()

    assert on_base(base(), post=_answers(next_id)) == "source_error"


def test_a_valid_answer_over_the_body_cap_is_refused() -> None:
    # Valid JSON with the right id and result, one byte over 4 MiB: only the cap refuses it
    # (C13 N2, #1565); the real transport's own cap is the case of the local server below.
    def padded(_call: dict[str, Any], raw: bytes) -> bytes:
        head = raw[:-1] + b',"pad":"'
        return head + b"a" * (4 * 1024 * 1024 + 1 - len(head) - 2) + b'"}'

    assert len(padded({}, b'{"x":1}')) == 4 * 1024 * 1024 + 1
    assert on_base(base(), post=_answers(padded)) == "source_error"
    assert on_base(base(), post=_answers(lambda _c, raw: raw)) != "source_error"


def test_source_error_quantity_and_answer_forms() -> None:
    assert on_base(base(eth_chainId="0x02105")) == "source_error"
    # an id of 1.0 is the number 1, as in JavaScript; a BOM is dropped, as `Response.text()` does
    answer = b'\xef\xbb\xbf{"jsonrpc":"2.0","id":1.0,"result":"0x1"}'
    assert on_base(base(), post=lambda *_: (200, answer)) == "source_error"  # another chain


def test_no_read_for_pending_or_bad_entry() -> None:
    calls: list[str] = []
    post = fake_post(base(), calls)
    opts: dict[str, Any] = {
        "rpc_url": "https://rpc.example",
        "expected_anchor_address": ADDR,
        "from_": FROM,
        "post": post,
    }
    pending = {"chain": BASE, "tx": None, "status": "pending", "block": None, "block_time": None}
    assert check_anchor_on_chain(ANCHOR, pending, **opts).result == "not_found"
    assert check_anchor_on_chain({**ANCHOR, "root": "x"}, BASE_ENTRY, **opts).result == "wrong_data"
    assert check_anchor_on_chain(ANCHOR, {**BASE_ENTRY, "tx": "x"}, **opts).result == "wrong_data"
    assert calls == []


@pytest.mark.parametrize(
    "over",
    [
        {"from_": "x"},
        {"rpc_url": "file:///x"},
        # plain http lets anyone on the path answer for the RPC: only a loopback host may use it
        {"rpc_url": "http://rpc.example"},
        {"rpc_url": "http://127.0.0.1.example"},
        {"rpc_url": "http://localhost.example:8545"},
        {"rpc_url": "http://10.0.0.1:8545"},
        {"rpc_url": "https://"},
        {"rpc_url": "not a url"},
        {"rpc_url": "http://[::1"},
        {"expected_anchor_address": SOL_ADDR},
        {"timeout": 0},
        {"timeout": -1},
        {"timeout": float("nan")},
        {"timeout": 86_401},
        {"timeout": True},
    ],
)
def test_options_out_of_form_raise(over: dict[str, Any]) -> None:
    with pytest.raises(TypeError):
        on_base(base(), **over)


@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1:8545",
        "http://localhost:8545",
        "http://[::1]:8545",
        "HTTPS://rpc.example/v1",
    ],
)
def test_rpc_url_https_or_loopback_http(url: str) -> None:
    assert on_base(base(), rpc_url=url) == "anchored"


@pytest.mark.parametrize(
    "receipt_tx",
    [{"transactionHash": "0x" + "01" * 32}, {}],
    ids=["a receipt of another transaction", "a receipt without a transaction hash"],
)
def test_receipt_of_another_transaction(receipt_tx: dict[str, Any]) -> None:
    receipt = {"status": "0x1", "blockHash": BLOCK_HASH, "blockNumber": "0x64", **receipt_tx}
    assert on_base(base(eth_getTransactionReceipt=receipt)) == "source_error"


def solana(**over: Any) -> Handler:
    message = {
        "accountKeys": [
            {"pubkey": SOL_ADDR, "signer": True, "writable": True, "source": "transaction"}
        ],
        "instructions": [
            {
                "programId": "ComputeBudget111111111111111111111111111111",
                "accounts": [],
                "data": "3",
            },
            {
                "program": "spl-memo",
                "programId": "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
                "parsed": solana_anchor_memo(ENTRY),
            },
        ],
        **over.get("message", {}),
    }

    def handler(method: str, _params: list[Any]) -> Any:
        if method in over:
            v = over[method]
            if isinstance(v, RpcFail):
                raise v
            return v
        if method == "getGenesisHash":
            return SOLANA_GENESIS
        if method == "getTransaction":
            return {
                "slot": 300,
                "version": "legacy",
                "transaction": {"signatures": [SIG], "message": message},
                "meta": {"err": None, **over.get("meta", {})},
            }
        if method == "getBlockTime":
            return TIME
        raise RpcFail(-32601)

    return handler


SOL_ENTRY = {
    "chain": SOLANA,
    "tx": SIG,
    "status": "anchored",
    "block": "300",
    "block_time": TIME_ISO,
}


def on_solana(handler: Handler, **over: Any) -> str:
    opts: dict[str, Any] = {
        "rpc_url": "https://rpc.example",
        "expected_anchor_address": SOL_ADDR,
        "from_": FROM,
        "post": fake_post(handler),
        **over,
    }
    return check_anchor_on_chain(ANCHOR, SOL_ENTRY, **opts).result


def test_solana_anchored() -> None:
    v = check_anchor_on_chain(
        ANCHOR,
        SOL_ENTRY,
        rpc_url="https://rpc.example",
        expected_anchor_address=SOL_ADDR,
        from_=FROM,
        post=fake_post(solana()),
    )
    assert (v.result, v.block_time, v.block) == ("anchored", TIME_ISO, "300")


_MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"


@pytest.mark.parametrize(
    ("over", "want"),
    [
        ({"getTransaction": None, "getSignatureStatuses": {"value": [None]}}, "not_found"),
        (
            {
                "getTransaction": None,
                "getSignatureStatuses": {"value": [{"confirmationStatus": "confirmed"}]},
            },
            "not_final",
        ),
        ({"getBlockTime": None}, "not_final"),
        ({"message": {"accountKeys": [{"pubkey": OTHER, "signer": True}]}}, "wrong_sender"),
        (
            {
                "message": {
                    "accountKeys": [
                        {"pubkey": SOL_ADDR, "signer": True},
                        {"pubkey": OTHER, "signer": True},
                    ]
                }
            },
            "wrong_data",
        ),
        (
            {
                "message": {
                    "instructions": [{"programId": _MEMO, "parsed": f"LRA1:20261216:32:{ROOT}"}]
                }
            },
            "wrong_data",
        ),
        (
            {
                "message": {
                    "instructions": [
                        {
                            "programId": "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
                            "parsed": solana_anchor_memo(ENTRY),
                        }
                    ]
                }
            },
            "wrong_data",
        ),
        (
            {
                "message": {
                    "instructions": [
                        {"programId": _MEMO, "parsed": solana_anchor_memo(ENTRY)},
                        {"programId": "11111111111111111111111111111111", "parsed": {}},
                    ]
                }
            },
            "wrong_data",
        ),
        ({"getTransaction": RpcFail(-32015)}, "wrong_data"),
        ({"meta": {"err": {"InstructionError": [0, "Custom"]}}}, "failed_tx"),
        ({"getGenesisHash": "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"}, "source_error"),
        (
            {
                "getTransaction": None,
                "getSignatureStatuses": {"value": [{"confirmationStatus": "finalized"}]},
            },
            "source_error",
        ),
        ({"getTransaction": RpcFail(-32000)}, "source_error"),
        ({"getBlockTime": 1.5}, "source_error"),
        ({"getBlockTime": True}, "source_error"),
        ({"getBlockTime": -1}, "source_error"),
    ],
)
def test_solana_results(over: dict[str, Any], want: str) -> None:
    assert on_solana(solana(**over)) == want


def test_solana_window() -> None:
    assert on_solana(solana(), from_="2026-12-12T00:00:00.000Z") == "wrong_sender"


def test_the_default_transport_takes_no_proxy_for_loopback_http(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import http.server
    import threading

    seen: list[str] = []

    class Rpc(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            seen.append(req["method"])
            answer = json.dumps({"jsonrpc": "2.0", "id": req["id"], "result": "0x1"}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(answer)))
            self.end_headers()
            self.wfile.write(answer)

        def log_message(self, *_: Any) -> None:
            pass

    # a proxy that answers nothing: a request sent through it never reaches the server
    for name in ("no_proxy", "NO_PROXY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("http_proxy", "http://192.0.2.1:9")
    monkeypatch.setenv("HTTP_PROXY", "http://192.0.2.1:9")
    server = http.server.HTTPServer(("127.0.0.1", 0), Rpc)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        url = f"http://127.0.0.1:{server.server_address[1]}/rpc"
        assert on_base(base(), rpc_url=url, post=None, timeout=1) == "source_error"
    finally:
        server.shutdown()
    assert seen == ["eth_chainId"]


def test_the_default_transport_posts_once_and_follows_no_redirect() -> None:
    import http.server
    import threading

    seen: list[str] = []

    class Rpc(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            seen.append(f"{self.path} {self.headers['Content-Type']} {req['method']}")
            if self.path == "/moved":
                # 302: urllib alone would follow it, as a GET
                self.send_response(302)
                self.send_header("Location", "/rpc")
                self.end_headers()
                return
            if self.path == "/down":
                self.send_response(500)
                self.end_headers()
                return
            if self.path == "/big":
                self.send_response(200)
                self.end_headers()
                tail = b'{"jsonrpc":"2.0","id":1,"result":"0x2105"}'
                self.wfile.write(b" " * (4 * 1024 * 1024) + tail)
                return
            if self.path == "/drip":
                self.send_response(200)
                self.end_headers()
                try:
                    for _ in range(40):
                        self.wfile.write(b" ")
                        self.wfile.flush()
                        time.sleep(0.1)
                except OSError:
                    pass
                return
            answer = json.dumps({"jsonrpc": "2.0", "id": req["id"], "result": "0x1"}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(answer)))
            self.end_headers()
            self.wfile.write(answer)

        def do_GET(self) -> None:
            seen.append(f"GET {self.path}")
            self.send_response(404)
            self.end_headers()

        def log_message(self, *_: Any) -> None:
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Rpc)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        for path in ("/rpc", "/moved", "/down"):
            # eth_chainId answers 0x1, another chain than Base: the call went and was read
            assert on_base(base(), rpc_url=url + path, post=None, timeout=5) == "source_error"
        # a valid answer past 4 MiB, by its leading spaces: never read whole
        assert on_base(base(), rpc_url=url + "/big", post=None, timeout=5) == "source_error"
        # an answer dripped one byte every 0.1 s for 4 s: each wait is short, the whole is cut off
        started = time.monotonic()
        assert on_base(base(), rpc_url=url + "/drip", post=None, timeout=0.5) == "source_error"
        assert time.monotonic() - started < 2
    finally:
        server.shutdown()
    assert seen == [
        "/rpc application/json eth_chainId",
        "/moved application/json eth_chainId",
        "/down application/json eth_chainId",
        "/big application/json eth_chainId",
        "/drip application/json eth_chainId",
    ]


# The self-review of PR 2b (S1): each check below is pinned by a case that fails without it.
def recording(handler: Handler, log: list[tuple[str, list[Any]]]) -> Handler:
    def h(method: str, params: list[Any]) -> Any:
        log.append((method, params))
        return handler(method, params)

    return h


def sol_tx(patch: Callable[[dict[str, Any]], None]) -> Handler:
    t = json.loads(json.dumps(solana()("getTransaction", [])))
    patch(t)
    return solana(getTransaction=t)


def _msg(t: dict[str, Any]) -> dict[str, Any]:
    message: dict[str, Any] = t["transaction"]["message"]
    return message


def _receipt(**over: Any) -> dict[str, Any]:
    return {
        "status": "0x1",
        "transactionHash": TX,
        "blockHash": BLOCK_HASH,
        "blockNumber": "0x64",
        **over,
    }


def _reread(block: dict[str, Any]) -> Handler:
    def h(m: str, p: list[Any]) -> Any:
        if m == "eth_getBlockByNumber" and p[0] != "finalized":
            return block
        return base()(m, p)

    return h


def test_calls_on_base() -> None:
    log: list[tuple[str, list[Any]]] = []
    assert on_base(recording(base(), log)) == "anchored"
    assert log == [
        ("eth_chainId", []),
        ("eth_getTransactionByHash", [TX]),
        ("eth_getTransactionReceipt", [TX]),
        ("eth_getBlockByNumber", ["finalized", False]),
        ("eth_getBlockByNumber", ["0x64", False]),
    ]


def test_calls_on_solana() -> None:
    log: list[tuple[str, list[Any]]] = []
    assert on_solana(recording(solana(), log)) == "anchored"
    assert log == [
        ("getGenesisHash", []),
        (
            "getTransaction",
            [
                SIG,
                {
                    "encoding": "jsonParsed",
                    "commitment": "finalized",
                    "maxSupportedTransactionVersion": 0,
                },
            ],
        ),
        ("getBlockTime", [300]),
    ]
    missing: list[tuple[str, list[Any]]] = []
    gone = solana(getTransaction=None, getSignatureStatuses={"value": [None]})
    assert on_solana(recording(gone, missing)) == "not_found"
    assert missing[-1] == ("getSignatureStatuses", [[SIG], {"searchTransactionHistory": True}])


@pytest.mark.parametrize(
    ("handler", "want"),
    [
        (base(eth_getTransactionReceipt=_receipt(blockHash="0x" + "12" * 32)), "not_final"),
        (base(eth_getTransactionReceipt=_receipt(blockNumber="0x65")), "source_error"),
        (base(eth_getTransactionReceipt="x"), "source_error"),
        (
            base(
                eth_getTransactionReceipt={
                    "transactionHash": TX,
                    "blockHash": BLOCK_HASH,
                    "blockNumber": "0x64",
                }
            ),
            "source_error",
        ),
        (_reread({"number": "0x999", "hash": BLOCK_HASH, "timestamp": hex(TIME)}), "source_error"),
        (_reread({"number": "0x64", "timestamp": hex(TIME)}), "source_error"),
        (base(tx={"from": 1}), "source_error"),
        (base(tx={"value": "1"}), "source_error"),
        (base(tx={"input": "0xzz"}), "source_error"),
        # the order of ADR-023 §4.2: sender before data before success
        (
            base(
                tx={"from": "0x" + "aa" * 20, "to": "0x" + "aa" * 20, "value": "0x1"},
                eth_getTransactionReceipt=_receipt(status="0x0"),
            ),
            "wrong_sender",
        ),
        (
            base(tx={"value": "0x1"}, eth_getTransactionReceipt=_receipt(status="0x0")),
            "wrong_data",
        ),
    ],
    ids=[
        "receipt in another block",
        "receipt of another block number",
        "receipt a string",
        "receipt without status",
        "re-read block of another number",
        "re-read block without hash",
        "sender not a string",
        "value not a quantity",
        "data not hex",
        "sender before data before success",
        "data before success",
    ],
)
def test_base_pinned(handler: Handler, want: str) -> None:
    assert on_base(handler) == want


def _set(path: str, value: Any) -> Callable[[dict[str, Any]], None]:
    def patch(t: dict[str, Any]) -> None:
        if path == "signatures":
            t["transaction"]["signatures"] = value
        elif path in ("version",):
            t[path] = value
        elif path == "meta":
            t["meta"] = value
        elif path == "inner":
            t["meta"]["innerInstructions"] = value
        elif path == "memo_accounts":
            _msg(t)["instructions"][1]["accounts"] = value
        elif path == "v0_lookups":
            t["version"] = 0
            _msg(t)["addressTableLookups"] = value
        else:
            _msg(t)[path] = value

    return patch


@pytest.mark.parametrize(
    ("handler", "want"),
    [
        (sol_tx(_set("signatures", ["4" * 87])), "source_error"),
        (
            sol_tx(_set("accountKeys", [{"pubkey": SOL_ADDR, "signer": False, "writable": True}])),
            "wrong_sender",
        ),
        (sol_tx(_set("accountKeys", [SOL_ADDR])), "source_error"),
        (sol_tx(_set("instructions", {})), "source_error"),
        (sol_tx(_set("meta", {})), "source_error"),
        (sol_tx(_set("version", 7)), "source_error"),
        (sol_tx(_set("version", True)), "source_error"),
        (sol_tx(_set("version", 0.0)), "anchored"),
        (sol_tx(_set("accountKeys", [])), "source_error"),
        (
            sol_tx(_set("accountKeys", [{"pubkey": SOL_ADDR, "signer": 1, "writable": True}])),
            "source_error",
        ),
        (sol_tx(_set("v0_lookups", [{"accountKey": SOL_ADDR}])), "wrong_data"),
        (sol_tx(_set("v0_lookups", [])), "anchored"),
        (sol_tx(_set("memo_accounts", [SOL_ADDR])), "wrong_data"),
        (sol_tx(_set("inner", [{"index": 1, "instructions": []}])), "wrong_data"),
        (solana(getTransaction=None, getSignatureStatuses={"value": ["x"]}), "source_error"),
        (solana(getTransaction=None, getSignatureStatuses={"value": [None, None]}), "source_error"),
        (solana(getTransaction=None, getSignatureStatuses={"value": []}), "source_error"),
    ],
    ids=[
        "another first signature",
        "payer did not sign",
        "keys as strings",
        "instructions not a list",
        "meta without err",
        "version 7",
        "version True",
        "version 0.0, as JSON may write 0",
        "no account keys",
        "signer not a boolean",
        "v0 with a lookup table",
        "v0 without one",
        "memo with account keys",
        "inner instruction",
        "status entry not an object",
        "two status entries",
        "no status entry",
    ],
)
def test_solana_pinned(handler: Handler, want: str) -> None:
    assert on_solana(handler) == want


def test_solana_until() -> None:
    until = datetime.fromtimestamp(TIME - 1, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    assert on_solana(solana(), until=until) == "wrong_sender"


def test_source_error_jsonrpc_and_bytes() -> None:
    def rewrite(edit: Callable[[bytes], bytes]) -> Any:
        inner = fake_post(base())

        def post(url: str, body: bytes, timeout: float) -> tuple[int, bytes]:
            status, raw = inner(url, body, timeout)
            return status, edit(raw)

        return post

    assert on_base(base(), post=rewrite(lambda b: b.replace(b'"2.0"', b'"1.0"'))) == "source_error"
    assert on_base(base(), post=rewrite(lambda b: b[:-1] + b"\xff}")) == "source_error"


def test_post_out_of_form_raises() -> None:
    pending = {"chain": BASE, "tx": None, "status": "pending", "block": None, "block_time": None}
    with pytest.raises(TypeError):
        check_anchor_on_chain(
            ANCHOR,
            pending,
            rpc_url="https://rpc.example",
            expected_anchor_address=ADDR,
            from_=FROM,
            post="x",  # type: ignore[arg-type]
        )


def test_record_refuses_a_size_past_32_bits() -> None:
    from dataclasses import replace

    with pytest.raises(ValueError):
        evm_anchor_data(replace(ENTRY, tree_size=2**32))


# ADR-035 §5: the record may be followed by exactly one ERC-8021 suffix that ends the data. The
# cases are shared with the TypeScript SDK (tests/contract/vectors/anchor-suffix.json).
_SUFFIX = json.loads(
    (Path(__file__).resolve().parents[3] / "tests/contract/vectors/anchor-suffix.json").read_text(
        "utf-8"
    )
)["cases"]


def test_suffix_vectors_hold_both_results() -> None:
    assert {c["result"] for c in _SUFFIX} == {"anchored", "wrong_data"}


@pytest.mark.parametrize("case", _SUFFIX, ids=[c["name"] for c in _SUFFIX])
def test_what_may_follow_the_record(case: dict[str, str]) -> None:
    data = evm_anchor_data(ENTRY) + case["tail"]
    assert on_base(base(tx={"input": data})) == case["result"]


def test_a_suffix_never_stands_in_for_the_record() -> None:
    valid = next(c for c in _SUFFIX if c["name"] == "one suffix with the app code")
    for data in ("0x" + valid["tail"], evm_anchor_data(ENTRY)[:-2] + "00" + valid["tail"]):
        assert on_base(base(tx={"input": data})) == "wrong_data"
