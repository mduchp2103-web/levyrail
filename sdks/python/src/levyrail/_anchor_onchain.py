"""Receipt anchoring, on-line part (ADR-023 §4.2 `check_anchor_on_chain`): reads one chain's
record of an anchor entry from the reader's own JSON-RPC and checks it. The same steps, order and
results as packages/sdk-ts/src/anchor/onchain.ts. The RPC URL and the anchor address with its
window come from the caller, never from the receipt. It reads only; it never sends a transaction.
A source that does not answer usably gives `source_error`, never an exception; only arguments out
of form raise. Standard library only."""

from __future__ import annotations

import json
import re
import threading
import time
import urllib.parse
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date
from typing import Any, Literal

from levyrail._anchor import _Entry, _int, _is_chain_entry, _parse_entry
from levyrail._erc8021 import anchor_data_holds

AnchorChainResult = Literal[
    "anchored",
    "not_found",
    "not_final",
    "wrong_sender",
    "wrong_data",
    "failed_tx",
    "source_error",
]

#: Sends one JSON-RPC body to the URL and gives back the HTTP status and the answer's bytes. It is
#: called with the URL, the body and the timeout in seconds; whatever it raises is `source_error`.
Post = Callable[[str, bytes, float], "tuple[int, bytes]"]


@dataclass(frozen=True)
class AnchorChainVerdict:
    """The result and, for `anchored`, the block's time (ADR-018 §2 format) and its number or
    slot, as read."""

    result: AnchorChainResult
    block_time: str | None = None
    block: str | None = None


#: SPL Memo v2 (ADR-023 §5.1).
MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
_COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111"
_EVM_ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}")
_SOLANA_ADDRESS = re.compile(r"[1-9A-HJ-NP-Za-km-z]{32,44}")
# at most 256 bits, as every quantity of the EVM: a longer one is out of shape
_QUANTITY = re.compile(r"0x(0|[1-9a-f][0-9a-f]{0,63})")
_HASH = re.compile(r"0x[0-9a-f]{64}")
_HEX_DATA = re.compile(r"0x(?:[0-9a-f]{2})*")
#: plain http lets anyone on the path answer for the RPC, so only a loopback host may use it
_LOOPBACK = frozenset({"localhost", "127.0.0.1", "::1"})
_RFC3339 = re.compile(
    r"([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]+))?"
    r"(?:Z|([+-])([0-9]{2}):([0-9]{2}))"
)
_MAX_BODY = 4 * 1024 * 1024
_MAX_TIME_MS = 253_402_300_799_999
_EPOCH = date(1970, 1, 1).toordinal()


class _SourceError(Exception):
    """A source that did not answer usably."""


class _RpcError(_SourceError):
    def __init__(self, code: int | None) -> None:
        super().__init__("JSON-RPC error")
        self.code = code


def evm_anchor_data(a: _Entry) -> str:
    """The 44 bytes of a Base record, as `0x` and lower-case hex: "LRA1" ‖ date ‖ size ‖ root."""
    # an entry from the parser always fits; a hand-made one with a size past 32 bits does not
    if not 0 <= a.tree_size <= 0xFFFFFFFF:
        raise ValueError("tree_size is above 32 bits")
    return f"0x4c524131{int(a.period.replace('-', '')):08x}{a.tree_size:08x}{a.root}"


def solana_anchor_memo(a: _Entry) -> str:
    """The memo of a Solana record: `LRA1:<YYYYMMDD>:<tree_size>:<root>`."""
    return f"LRA1:{int(a.period.replace('-', ''))}:{a.tree_size}:{a.root}"


def _rfc3339_ms(t: Any) -> int | None:
    """An RFC 3339 time from 1970 on, as milliseconds (a fraction is cut to milliseconds); None
    when it is not one. The same rule as the TypeScript SDK's `rfc3339Ms`."""
    m = _RFC3339.fullmatch(t) if isinstance(t, str) else None
    if m is None:
        return None
    y, mo, d, h, mi, s = (int(m.group(i)) for i in range(1, 7))
    oh, om = int(m.group(9) or 0), int(m.group(10) or 0)
    try:
        day = date(y, mo, d)
    except ValueError:
        return None
    if y < 1970 or h > 23 or mi > 59 or s > 59 or oh > 23 or om > 59:
        return None
    sign = -1 if m.group(8) == "-" else 1
    frac = int((m.group(7) or "")[:3].ljust(3, "0"))
    days = day.toordinal() - _EPOCH
    return (
        days * 86_400_000 + ((h * 60 + mi) * 60 + s) * 1000 + frac - sign * (oh * 60 + om) * 60_000
    )


def _time_ms(t: Any) -> int:
    ms = _rfc3339_ms(t)
    if ms is None:
        raise TypeError("from_ and until are RFC 3339 times from 1970 on")
    return ms


def _iso(seconds: int) -> str:
    ms = seconds * 1000
    # up to the end of year 9999, the form `toISOString` keeps without a sign
    if not 0 <= ms <= _MAX_TIME_MS:
        raise _SourceError("not a time")
    day = date.fromordinal(_EPOCH + ms // 86_400_000)
    rest = ms % 86_400_000
    h, rest = divmod(rest, 3_600_000)
    mi, rest = divmod(rest, 60_000)
    s, frac = divmod(rest, 1000)
    return f"{day.isoformat()}T{h:02d}:{mi:02d}:{s:02d}.{frac:03d}Z"


def _no_constant(name: str) -> Any:
    raise ValueError(f"{name} is not JSON")


def _number(x: Any) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool)


def _rpc_url_allowed(value: object) -> bool:
    if not isinstance(value, str):
        return False
    try:
        url = urllib.parse.urlsplit(value)
        host = url.hostname
    except ValueError:
        return False
    if not host:
        return False
    scheme = url.scheme.lower()
    return scheme == "https" or (scheme == "http" and host in _LOOPBACK)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        raise _SourceError("redirect")


def _urllib_post(url: str, body: bytes, timeout: float) -> tuple[int, bytes]:
    """One POST, ended within about twice ``timeout`` whatever the source does (R6PY-6): urllib
    bounds each wait, and a source that drips the head of its answer a byte at a time never lets one
    wait run out, so the whole call runs in a helper thread that the caller stops waiting for. The
    helper and its socket can outlive the call for as long as the source keeps dripping; they end
    when the source stops or closes."""
    result: list[tuple[int, bytes]] = []
    failure: list[BaseException] = []

    def work() -> None:
        try:
            result.append(_post_once(url, body, timeout))
        except BaseException as e:  # carried to the caller's thread
            failure.append(e)

    worker = threading.Thread(target=work, daemon=True)
    worker.start()
    worker.join(2 * timeout)
    if result:
        return result[0]
    if failure:
        # popped, so that the traceback does not keep a cycle back to this list: an HTTPError holds
        # its socket open until the cycle is collected
        raise failure.pop()
    raise _SourceError("too slow")


def _post_once(url: str, body: bytes, timeout: float) -> tuple[int, bytes]:
    # the scheme is https, or http for a loopback host, checked by check_anchor_on_chain first
    request = urllib.request.Request(  # noqa: S310
        url, data=body, method="POST", headers={"Content-Type": "application/json"}
    )
    handlers: list[urllib.request.BaseHandler] = [_NoRedirect()]
    if urllib.parse.urlsplit(url).scheme.lower() == "http":
        # loopback only: never through a proxy from the environment, which would see it in clear
        handlers.append(urllib.request.ProxyHandler({}))
    opener = urllib.request.build_opener(*handlers)
    # `timeout` bounds each wait and, from the first byte of the answer on, the whole read: a
    # source that drips its answer is cut off, so the call ends within about twice `timeout`
    with opener.open(request, timeout=timeout) as res:
        deadline = time.monotonic() + timeout
        raw = bytearray()
        while len(raw) <= _MAX_BODY:
            if time.monotonic() > deadline:
                raise _SourceError("too slow")
            chunk = res.read1(_MAX_BODY + 1 - len(raw))
            if not chunk:
                break
            raw += chunk
        return int(res.status), bytes(raw)


class _Rpc:
    def __init__(self, url: str, post: Post, timeout: float) -> None:
        self._url, self._post, self._timeout, self._id = url, post, timeout, 0

    def __call__(self, method: str, params: list[Any]) -> Any:
        self._id += 1
        call = {"jsonrpc": "2.0", "id": self._id, "method": method, "params": params}
        try:
            status, raw = self._post(self._url, json.dumps(call).encode(), self._timeout)
        except Exception:  # any failure of the transport is the source's (hard rule 5: read only)
            raise _SourceError("unreachable") from None
        if type(status) is not int or not isinstance(raw, (bytes, bytearray)):
            raise _SourceError("not an answer of the transport")
        if status != 200:
            raise _SourceError(f"HTTP {status}")
        if len(raw) > _MAX_BODY:
            raise _SourceError("too large")
        try:
            body = json.loads(raw.decode("utf-8-sig"), parse_constant=_no_constant)
        except (ValueError, RecursionError):
            raise _SourceError("not JSON") from None
        if not isinstance(body, dict):
            raise _SourceError("not an answer to this call")
        answer_id = body.get("id")
        if not _number(answer_id) or answer_id != self._id or body.get("jsonrpc") != "2.0":
            raise _SourceError("not an answer to this call")
        if "error" in body:
            error = body["error"]
            code = error.get("code") if isinstance(error, dict) else None
            raise _RpcError(_int(code) if _number(code) else None)
        if "result" not in body:
            raise _SourceError("no result")
        return body["result"]


def _quantity(x: Any) -> int:
    if not isinstance(x, str) or _QUANTITY.fullmatch(x) is None:
        raise _SourceError("not a quantity")
    return int(x, 16)


def _lower(x: Any) -> str | None:
    """A string in lower case; anything else is None."""
    return x.lower() if isinstance(x, str) else None


def _obj(x: Any) -> dict[str, Any] | None:
    return x if isinstance(x, dict) else None


@dataclass(frozen=True)
class _Window:
    start: int
    end: int | None
    address: str

    def holds(self, ms: int) -> bool:
        return ms >= self.start and (self.end is None or ms < self.end)


def _check_evm(read: _Rpc, chain: str, tx: str, a: _Entry, w: _Window) -> AnchorChainVerdict:
    """Base and Base Sepolia (ADR-023 §4.2, §5.1, §5.2)."""
    if f"eip155:{_quantity(read('eth_chainId', []))}" != chain:
        raise _SourceError("another chain")
    t = read("eth_getTransactionByHash", [tx])
    if t is None:
        return AnchorChainVerdict("not_found")
    o = _obj(t)
    if o is None or _lower(o.get("hash")) != tx:
        raise _SourceError("another transaction")
    if o.get("blockNumber", ...) is None or o.get("blockHash", ...) is None:
        return AnchorChainVerdict("not_final")
    number = _quantity(o.get("blockNumber"))
    block_hash = _lower(o.get("blockHash")) or ""
    if _HASH.fullmatch(block_hash) is None:
        raise _SourceError("not a block hash")
    raw_receipt = read("eth_getTransactionReceipt", [tx])
    if raw_receipt is None:
        return AnchorChainVerdict("not_final")
    receipt = _obj(raw_receipt)
    if receipt is None:
        raise _SourceError("not a receipt")
    if _lower(receipt.get("transactionHash")) != tx:
        raise _SourceError("a receipt of another transaction")
    receipt_block = _lower(receipt.get("blockHash"))
    if receipt_block is None or _HASH.fullmatch(receipt_block) is None:
        raise _SourceError("not a block hash")
    if receipt_block != block_hash:
        return AnchorChainVerdict("not_final")
    if _quantity(receipt.get("blockNumber")) != number:
        raise _SourceError("another block number")
    status = receipt.get("status")
    if status not in ("0x0", "0x1"):
        raise _SourceError("not a status")
    finalized = _obj(read("eth_getBlockByNumber", ["finalized", False]))
    if finalized is None:
        raise _SourceError("no finalized block")
    if _quantity(finalized.get("number")) < number:
        return AnchorChainVerdict("not_final")
    block = _obj(read("eth_getBlockByNumber", [hex(number), False]))
    if block is None:
        raise _SourceError("no block")
    # the block re-read by number must be the transaction's: otherwise it is not canonical here
    reread = _lower(block.get("hash"))
    if reread is None or _HASH.fullmatch(reread) is None:
        raise _SourceError("not a block hash")
    if _quantity(block.get("number")) != number:
        raise _SourceError("another block")
    if reread != block_hash:
        return AnchorChainVerdict("not_final")
    seconds = _quantity(block.get("timestamp"))
    block_time = _iso(seconds)

    # an answer out of shape is the source's fault, never a fact about the anchor
    sender = _lower(o.get("from"))
    if sender is None or _EVM_ADDRESS.fullmatch(sender) is None:
        raise _SourceError("not a sender")
    raw_to = o.get("to", ...)
    to = None if raw_to is None else _lower(raw_to)
    if raw_to is not None and (to is None or _EVM_ADDRESS.fullmatch(to) is None):
        raise _SourceError("not a recipient")
    data = _lower(o.get("input"))
    if data is None or _HEX_DATA.fullmatch(data) is None:
        raise _SourceError("not data")
    value = _quantity(o.get("value"))
    if sender != w.address.lower() or not w.holds(seconds * 1000):
        return AnchorChainVerdict("wrong_sender")
    # the record, alone or followed by exactly one ERC-8021 suffix (ADR-035 §5)
    if to != sender or value != 0 or not anchor_data_holds(data, evm_anchor_data(a)):
        return AnchorChainVerdict("wrong_data")
    if status != "0x1":
        return AnchorChainVerdict("failed_tx")
    return AnchorChainVerdict("anchored", block_time, str(number))


def _check_solana(
    read: _Rpc, chain: str, signature: str, a: _Entry, w: _Window
) -> AnchorChainVerdict:
    """Solana and Solana devnet (ADR-023 §4.2, §5.1, §5.2)."""
    genesis = read("getGenesisHash", [])
    if not isinstance(genesis, str) or f"solana:{genesis[:32]}" != chain:
        raise _SourceError("another chain")
    options = {
        "encoding": "jsonParsed",
        "commitment": "finalized",
        "maxSupportedTransactionVersion": 0,
    }
    try:
        t = read("getTransaction", [signature, options])
    except _RpcError as e:
        # a transaction version above 0 is never an anchor record (ADR-023 §5.1)
        if e.code == -32015:
            return AnchorChainVerdict("wrong_data")
        raise
    if t is None:
        statuses = _obj(
            read("getSignatureStatuses", [[signature], {"searchTransactionHistory": True}])
        )
        value = statuses.get("value") if statuses is not None else None
        if not isinstance(value, list) or len(value) != 1:
            raise _SourceError("no status")
        if value[0] is None:
            return AnchorChainVerdict("not_found")
        status = _obj(value[0])
        if status is None:
            raise _SourceError("not a status")
        if status.get("confirmationStatus") == "finalized":
            raise _SourceError("finalized but not returned")
        return AnchorChainVerdict("not_final")
    o = _obj(t)
    transaction = _obj(o.get("transaction")) if o is not None else None
    message = _obj(transaction.get("message")) if transaction is not None else None
    meta = _obj(o.get("meta")) if o is not None else None
    signatures = transaction.get("signatures") if transaction is not None else None
    if o is None or message is None or meta is None or not isinstance(signatures, list):
        raise _SourceError("not a transaction")
    if not signatures or signatures[0] != signature:
        raise _SourceError("another transaction")
    if "err" not in meta:
        raise _SourceError("no err")
    slot = _int(o.get("slot"))
    if slot is None or slot < 0:
        raise _SourceError("no slot")
    time = read("getBlockTime", [slot])
    # until Solana gives the block a time, the record is not final for this check (ADR-023 §4.1)
    if time is None:
        return AnchorChainVerdict("not_final")
    seconds = _int(time)
    if seconds is None:
        raise _SourceError("not a time")
    block_time = _iso(seconds)

    # `jsonParsed` keys are objects; plain strings mean the source ignored the encoding asked for
    keys = message.get("accountKeys")
    if not isinstance(keys, list) or not keys:
        raise _SourceError("no account keys")
    parsed: list[dict[str, Any]] = []
    for k in keys:
        key = _obj(k)
        if key is None or not isinstance(key.get("pubkey"), str):
            raise _SourceError("account keys not parsed")
        if not isinstance(key.get("signer"), bool):
            raise _SourceError("account keys not parsed")
        parsed.append(key)
    instructions = message.get("instructions")
    if not isinstance(instructions, list) or any(_obj(i) is None for i in instructions):
        raise _SourceError("not instructions")
    version = o.get("version")
    if version != "legacy" and not (_number(version) and version == 0):
        raise _SourceError("not a transaction version")
    payer = parsed[0]
    if payer.get("signer") is not True or payer.get("pubkey") != w.address:
        return AnchorChainVerdict("wrong_sender")
    if not w.holds(seconds * 1000):
        return AnchorChainVerdict("wrong_sender")

    # the anchor key is the only signer, the memo the only instruction but compute budget ones, with
    # no account keys (§5.1), no lookup table and no inner instruction
    signers = [k for k in parsed if k.get("signer") is True]
    lookups = message.get("addressTableLookups")
    inner = meta.get("innerInstructions")
    if (
        len(signers) != 1
        or (isinstance(lookups, list) and len(lookups) > 0)
        or (isinstance(inner, list) and len(inner) > 0)
    ):
        return AnchorChainVerdict("wrong_data")
    rest = [i for i in instructions if i.get("programId") != _COMPUTE_BUDGET]
    memo = rest[0] if rest else None
    accounts = memo.get("accounts") if memo is not None else None
    if (
        len(rest) != 1
        or memo is None
        or memo.get("programId") != MEMO_PROGRAM
        or memo.get("parsed") != solana_anchor_memo(a)
        or (isinstance(accounts, list) and len(accounts) > 0)
    ):
        return AnchorChainVerdict("wrong_data")
    if meta.get("err", ...) is not None:
        return AnchorChainVerdict("failed_tx")
    return AnchorChainVerdict("anchored", block_time, str(slot))


def check_anchor_chain_options(
    chain: str,
    *,
    rpc_url: str,
    expected_anchor_address: str,
    from_: str,
    until: str | None = None,
    post: Post | None = None,
    timeout: float = 10.0,
) -> None:
    """The checks `check_anchor_on_chain` makes of its arguments, made at once for one trusted
    address of `chain` (a CAIP-2 id): a caller that checks several entries can refuse arguments
    out of form before any read. Raises TypeError, as `check_anchor_on_chain` would."""
    _time_ms(from_)
    if until is not None:
        _time_ms(until)
    if not _rpc_url_allowed(rpc_url):
        raise TypeError("rpc_url is an https URL, or http for a loopback host")
    if not _number(timeout) or not 0 < timeout <= 86_400:
        raise TypeError("timeout is a number of seconds above 0, at most one day")
    if post is not None and not callable(post):
        raise TypeError("post is a function")
    form = _EVM_ADDRESS if chain.startswith("eip155:") else _SOLANA_ADDRESS
    if (
        not isinstance(expected_anchor_address, str)
        or form.fullmatch(expected_anchor_address) is None
    ):
        raise TypeError("expected_anchor_address is an address of the entry's chain")


def check_anchor_on_chain(
    anchor: Any,
    chain_entry: Any,
    *,
    rpc_url: str,
    expected_anchor_address: str,
    from_: str,
    until: str | None = None,
    post: Post | None = None,
    timeout: float = 10.0,
) -> AnchorChainVerdict:
    """Reads one chain's record of an anchor entry (ADR-023 §4.2) from the reader's own RPC
    (`rpc_url`) and checks, in this order, that the transaction exists and is final; that it was
    sent by `expected_anchor_address` in a block whose time is at or after `from_` and before
    `until`; that its data is exactly the record of §5.1 for this entry's `period`, `tree_size` and
    `root`; and that it succeeded. A chain entry without a transaction (`pending`, `unknown`) is
    `not_found`; an entry out of form is `wrong_data`. It never uses a URL from the receipt, and
    `chains[]` alone never gives `anchored`. `post` replaces the HTTP call (urllib, no redirect
    followed) and returns the HTTP status as an `int` and the body as `bytes`; `timeout` is in
    seconds, bounds each network wait and, from the answer's first byte on, the read of the
    answer, and the whole request is cut off at twice `timeout` (a source that drips its answer
    gives `source_error`; its connection can stay open until the source stops)."""
    window = _Window(
        _time_ms(from_), None if until is None else _time_ms(until), expected_anchor_address
    )
    if not _rpc_url_allowed(rpc_url):
        raise TypeError("rpc_url is an https URL, or http for a loopback host")
    if not _number(timeout) or not 0 < timeout <= 86_400:
        raise TypeError("timeout is a number of seconds above 0, at most one day")
    if post is not None and not callable(post):
        raise TypeError("post is a function")
    a = _parse_entry(anchor)
    if a is None or not _is_chain_entry(chain_entry):
        return AnchorChainVerdict("wrong_data")
    chain, tx = chain_entry["chain"], chain_entry["tx"]
    evm = chain.startswith("eip155:")
    form = _EVM_ADDRESS if evm else _SOLANA_ADDRESS
    if (
        not isinstance(expected_anchor_address, str)
        or form.fullmatch(expected_anchor_address) is None
    ):
        raise TypeError("expected_anchor_address is an address of the entry's chain")
    if tx is None:
        return AnchorChainVerdict("not_found")
    read = _Rpc(rpc_url, post or _urllib_post, float(timeout))
    try:
        if evm:
            return _check_evm(read, chain, tx, a, window)
        return _check_solana(read, chain, tx, a, window)
    except _SourceError:
        return AnchorChainVerdict("source_error")
