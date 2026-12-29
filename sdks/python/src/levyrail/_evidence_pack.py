"""Off-line check of an evidence pack's list and signature (ADR-034 §4.2 as amended on 24/12/2026,
§4.4): the ZIP (bounded, no path that leaves it), `manifest.json` in its exact form, `manifest.jws`
(`levyrail.evidence_pack.v1`, header `typ` `levyrail-pack+jws`) against the keys the caller holds,
the payload against the list, and every file against its entry. The pack's own `jwks.json` is never
read here: it could hold anyone's key (§4.4). No network. Needs the optional `cryptography` package
for the signature (`pip install levyrail[verify]`).

What a pass says: Levyrail's key signed exactly this list of files and every file is the one listed.
It says nothing about the receipt inside, it does not date the list, and it does not show that the
list is the latest: the payload has no time and no sequence, so an older pack still verifies (§4.2).
Each item's proof stays its own JWS and its own anchor, and each JWS keeps its own verifier."""

from __future__ import annotations

import datetime
import hashlib
import json
import re
import struct
import zlib
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any, Literal, NamedTuple

from levyrail._canonical import canonical_bytes
from levyrail._receipt_payload import (
    _HASH,
    _ISSUER,
    _UUID,
    PayloadCheck,
    _Bad,
    _exact,
    _one_of,
    _text,
)
from levyrail._verify_receipt import LEVYRAIL_ISSUER, SignatureVerdict, _verify_jws

EVIDENCE_PACK_V1 = "levyrail.evidence_pack.v1"
EVIDENCE_PACK_MANIFEST_V1 = "levyrail.evidence_pack_manifest.v1"

#: The pack's size limit (§4.1), for the ZIP as sent and for what it holds once read.
MAX_PACK_BYTES = 25 * 1024 * 1024
_MAX_ENTRIES = 10_000
#: The most a list may add up to once read: ten times the pack. Nothing in §4.2 sets it; it keeps
#: the work for one pack bounded when a few listed files inflate to the full 25 MiB each.
MAX_TOTAL_BYTES = 10 * MAX_PACK_BYTES
#: A 16 KiB payload (ADR-018 §2) with a 68-byte header and a 64-byte signature in base64url.
_MAX_JWS = 91 + 1 + 21846 + 1 + 86
_TYP = "levyrail-pack+jws"

_PATH = re.compile(r"[a-z0-9][a-z0-9._-]*(?:/[a-z0-9][a-z0-9._-]*)*")
_SIZE = re.compile(r"0|[1-9][0-9]{0,7}")
_DAY = r"[0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])"
_CHECK = r"[a-z][a-z0-9_]{0,63}"
_ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
#: The closed meanings of a listed file, each with the only paths it may name (§4.2).
_MEANINGS: dict[str, re.Pattern[str]] = {
    code: re.compile(pattern)
    for code, pattern in {
        "readme": r"README\.txt",
        "receipt": r"receipt\.json",
        "receipt_signature": r"receipt\.jws",
        "public_keys": r"jwks\.json",
        "merkle_inclusion": rf"anchors/{_DAY}\.json",
        "merkle_root": rf"anchors/{_DAY}\.root",
        "timestamp_token": rf"anchors/{_DAY}\.tst",
        "evidence": rf"evidence/{_CHECK}\.json",
        "snapshot": rf"snapshot/{_CHECK}\.json",
        "recheck_receipt": rf"rechecks/{_ID}/receipt\.(?:json|jws)",
        "confirmation": rf"confirmations/{_ID}\.jws",
        "summary": r"summary\.pdf",
    }.items()
}
_SIGNING = ("manifest.json", "manifest.jws")
_AUDIENCES = ("private", "private_withheld", "public")
_PUBLIC_REFUSES = ("evidence", "snapshot", "recheck_receipt")

EvidencePackResult = Literal[
    "valid",
    "valid_key_retired",
    "unsigned",
    "manifest_mismatch",
    "file_mismatch",
    "malformed",
    "unknown_kid",
    "invalid_signature",
    "wrong_issuer",
    "key_revoked",
]


@dataclass(frozen=True)
class EvidencePackVerdict:
    """The first failing step of ADR-034 §4.2's verifier, or `valid` / `valid_key_retired`. A
    signature result is ADR-018 §6's, with that JWS in `signature`. `unsigned` is a pack whose
    files match its list but which has no `manifest.jws`: never a pass. `audience` is the list
    that was checked; `payload` is the signed payload, only for a pass; `files` the listed paths
    present in the ZIP."""

    result: EvidencePackResult
    audience: str | None = None
    signature: SignatureVerdict | None = None
    payload: dict[str, Any] | None = None
    files: list[str] | None = None
    problem: str | None = None


def check_pack_payload(value: Any) -> PayloadCheck:
    """Checks that `value` is exactly a `levyrail.evidence_pack.v1` payload (ADR-034 §4.2)."""
    try:
        p = _exact(
            value,
            "$",
            [
                "iss",
                "schema",
                "receipt_kind",
                "receipt_id",
                "audience",
                "files_sha256",
                "file_count",
            ],
        )
        if len(_text(p["iss"], "$.iss", _ISSUER)) > 8 + 253 + 6:
            raise _Bad("$.iss", "too long")
        if p["schema"] != EVIDENCE_PACK_V1:
            raise _Bad("$.schema", "not a known schema")
        _one_of(p["receipt_kind"], "$.receipt_kind", ("action", "verification"))
        _text(p["receipt_id"], "$.receipt_id", _UUID)
        _one_of(p["audience"], "$.audience", _AUDIENCES)
        _text(p["files_sha256"], "$.files_sha256", _HASH)
        _text(p["file_count"], "$.file_count", _SIZE)
        return PayloadCheck(ok=True, payload=p)
    except _Bad as bad:
        return PayloadCheck(ok=False, path=bad.path, problem=bad.problem)


def _bad(problem: str) -> EvidencePackVerdict:
    return EvidencePackVerdict("malformed", problem=problem)


def _pairs(items: list[tuple[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in items:
        if k in out:
            raise ValueError("duplicate key")
        out[k] = v
    return out


def _constant(name: str) -> Any:
    raise ValueError(name)


_PERIOD_IN_PATH = re.compile(r"anchors/([0-9]{4}-[0-9]{2}-[0-9]{2})\.[a-z]+")


def _real_period(path: str) -> bool:
    """An `anchors/` path names a date that exists (ADR-023's period)."""
    m = _PERIOD_IN_PATH.fullmatch(path)
    if m is None:
        return True
    try:
        datetime.date.fromisoformat(m.group(1))
    except ValueError:
        return False
    return True


def _named(name: str) -> bool:
    return len(name) <= 255 and (
        name in ("README.txt", *_SIGNING) or _PATH.fullmatch(name) is not None
    )


_EOCD = struct.Struct("<4s4H2LH")
_LOCAL = struct.Struct("<4s5H3L2H")
_CHUNK = 1 << 16


class _Entry(NamedTuple):
    start: int  # where its data begins in the file
    method: int
    csize: int
    usize: int
    crc: int


class _Pack:
    """An opened pack ZIP, read by this module and no other reader: the data of an entry is the
    `csize` bytes after its local header, and it is read only when it is exactly what the directory
    says (a stored entry of `usize` bytes; a deflate stream that ends exactly at `csize` and
    inflates to exactly `usize` bytes with the CRC given). Nothing is inflated until asked, and
    never past a limit the caller gives (ADR-034 §4.2: not past a listed size plus one byte)."""

    def __init__(self, data: bytes, entries: dict[str, _Entry]) -> None:
        self._data = data
        self._entries = entries
        self.names: list[str] = list(entries)

    def get(self, name: str, limit: int = MAX_PACK_BYTES) -> bytes | None:
        """The entry's bytes, at most `limit` + 1 of them; None when it is absent. Raises
        `_Unreadable` when it is not what the directory says."""
        if name not in self._entries:
            return None
        out = bytearray()
        for chunk in self._chunks(name, limit):
            out += chunk
        return bytes(out)

    def size(self, name: str) -> int | None:
        """The size the directory gives the entry, or None when there is no such entry."""
        e = self._entries.get(name)
        return None if e is None else e.usize

    def digest(self, name: str, limit: int) -> tuple[int, str]:
        """Its length (read to `limit` + 1 at most) and sha256."""
        h, n = hashlib.sha256(), 0
        for chunk in self._chunks(name, limit):
            h.update(chunk)
            n += len(chunk)
        return n, h.hexdigest()

    def _chunks(self, name: str, limit: int) -> Iterator[bytes]:
        e = self._entries[name]
        raw = memoryview(self._data)[e.start : e.start + e.csize]
        source = _stored(raw) if e.method == 0 else _inflated(raw)
        left, crc, total = limit + 1, 0, 0
        try:
            for chunk in source:
                total += len(chunk)
                crc = zlib.crc32(chunk, crc)
                if total > e.usize:
                    raise _Unreadable(name)
                yield chunk[:left]
                left -= len(chunk)
                if left <= 0:
                    return  # more than the caller allows: its size is wrong, whatever follows
        except zlib.error as err:
            raise _Unreadable(name) from err
        if total != e.usize or crc != e.crc:
            raise _Unreadable(name)


def _stored(raw: memoryview) -> Iterator[bytes]:
    for i in range(0, len(raw), _CHUNK):
        yield bytes(raw[i : i + _CHUNK])


def _inflated(raw: memoryview) -> Iterator[bytes]:
    """The inflated bytes of a deflate stream that ends exactly where `raw` does (zlib.error when
    it stops early; _Unreadable when bytes follow its final block), at most `_CHUNK` at a time."""
    d = zlib.decompressobj(-15)
    at = 0
    while not d.eof:
        feed = d.unconsumed_tail
        if not feed:
            feed = bytes(raw[at : at + _CHUNK])
            at += len(feed)
        # with no input left, zlib may still hold output that the limit per call kept back
        out = d.decompress(feed, _CHUNK)
        if out:
            yield out
        elif not feed:
            raise zlib.error("the stream stops before its final block")
    if d.unused_data or at != len(raw):
        raise _Unreadable("bytes after the final block")


class _Unreadable(Exception):
    pass


_CENTRAL = struct.Struct("<4s6H3L5H2L")
#: Flag bits a pack may use: 11 (UTF-8 names) and 1 and 2 (the deflate level the writer chose).
#: Bit 0 (encryption), 3 (a data descriptor: Levyrail writes the sizes up front, so nothing honest
#: sets it), 6 (strong encryption), 13 (masked headers) and the rest are refused.
_FLAGS_OK = 0x0806
#: Extra fields no pack holds: ZIP64 (`0x0001`), and the Info-ZIP "Unicode path" and "Unicode
#: comment" (`0x7075`, `0x6375`), which a reader may use to name an entry otherwise than its name
#: field does.
_EXTRAS_REFUSED = (0x0001, 0x7075, 0x6375)


#: The longest extra field a pack has: the writers of packs use none, or a timestamp.
_MAX_EXTRA = 256
#: A deflate stream is at most this much more than 1.01 times what it holds: zlib's own overhead on
#: data that does not compress is 0.03%, so more is padding, and padding is work for nothing.
_MAX_PADDING = 1024


def _extras_ok(extra: bytes) -> bool:
    """The extra field is short, and whole records of 4 bytes and a body, none of them one a pack
    refuses."""
    if len(extra) > _MAX_EXTRA:
        return False
    i = 0
    while i < len(extra):
        if i + 4 > len(extra):
            return False
        tag, size = struct.unpack_from("<2H", extra, i)
        if tag in _EXTRAS_REFUSED or i + 4 + size > len(extra):
            return False
        i += 4 + size
    return True


def _tiled(data: bytes) -> dict[str, _Entry] | None:
    """The entries by name when the file is exactly what ADR-034 §4.2 allows, else None: an end
    record that is the last 22 bytes and says what the file holds, a central directory that ends
    where it starts, every entry's local header agreeing with its directory record, and the entries
    tiling the file from byte 0 to the directory with no gap, overlap or hidden entry. The result
    is the one every reader that follows the directory (or the local headers in order) gets."""
    if len(data) < _EOCD.size or data[-_EOCD.size : -_EOCD.size + 4] != b"PK\x05\x06":
        return None
    _, disk, cd_disk, here, count, cd_size, cd_offset, comment = _EOCD.unpack(data[-_EOCD.size :])
    if (disk, cd_disk, comment) != (0, 0, 0) or here != count or count > _MAX_ENTRIES:
        return None
    if cd_offset + cd_size != len(data) - _EOCD.size:
        return None
    entries: dict[str, _Entry] = {}
    spans: list[tuple[int, int]] = []
    at = cd_offset
    for _ in range(count):
        if at + _CENTRAL.size > len(data) - _EOCD.size:
            return None
        (sig, _made, need, flags, method, _t, _d, crc, csize, usize, nlen, elen, clen, dsk, _ia,
         eattr, loff) = _CENTRAL.unpack_from(data, at)  # fmt: skip
        raw_name = data[at + _CENTRAL.size : at + _CENTRAL.size + nlen]
        extra = data[at + _CENTRAL.size + nlen : at + _CENTRAL.size + nlen + elen]
        at += _CENTRAL.size + nlen + elen + clen
        mode = (eattr >> 16) & 0o170000
        if (
            sig != b"PK\x01\x02"
            or at > cd_offset + cd_size
            or dsk != 0
            or clen != 0
            or (method == 0 and csize != usize)
            or need not in (10, 20)
            or (method == 8 and csize > usize + usize // 100 + _MAX_PADDING)
            or flags & ~_FLAGS_OK
            or method not in (0, 8)
            or mode not in (0, 0o100000)
            or eattr & 0x10
            or 0xFFFFFFFF in (csize, usize, loff)
            or not _extras_ok(extra)
        ):
            return None
        try:
            name = raw_name.decode("ascii")
        except UnicodeDecodeError:
            return None
        if not _named(name):
            return None
        local = _local_end(data, loff, raw_name, need, flags, method, crc, csize, usize)
        if local is None or local[1] > cd_offset or name in entries:
            return None
        entries[name] = _Entry(local[0], method, csize, usize, crc)
        spans.append((loff, local[1]))
    if at != cd_offset + cd_size:
        return None
    pos = 0
    for start, end in spans:  # in the directory's order: the entries tile the file in that order
        if start != pos:
            return None
        pos = end
    return entries if pos == cd_offset else None


def _local_end(
    data: bytes,
    at: int,
    name: bytes,
    need: int,
    flags: int,
    method: int,
    crc: int,
    csize: int,
    usize: int,
) -> tuple[int, int] | None:
    """Where the data of the entry at `at` starts and where the entry ends, when its local header
    says what its directory record says."""
    if at + _LOCAL.size > len(data):
        return None
    sig, lneed, lflags, lmethod, _t, _d, lcrc, lcsize, lusize, nlen, elen = _LOCAL.unpack_from(
        data, at
    )
    body = at + _LOCAL.size
    extra = data[body + nlen : body + nlen + elen]
    if (
        sig != b"PK\x03\x04"
        or (lneed, lflags, lmethod) != (need, flags, method)
        or data[body : body + nlen] != name
        or not _extras_ok(extra)
    ):
        return None
    start = body + nlen + elen
    end = start + csize
    return (start, end) if (lcrc, lcsize, lusize) == (crc, csize, usize) else None


def _open_pack(data: bytes) -> _Pack | str:
    """The ZIP, or why it is refused (`malformed`): ADR-034 §4.2's list of refusals."""
    if len(data) > MAX_PACK_BYTES:
        return "too large"
    # no ZIP64 locator before the end record
    if data[-_EOCD.size - 20 : -_EOCD.size - 16] == b"PK\x06\x07":
        return "a ZIP64 record"
    entries = _tiled(data)
    if entries is None:
        return "the archive is not exactly what its directory says"
    return _Pack(data, entries)


def _entry_ok(e: Any) -> bool:
    """One entry of the list: exactly `path`, `meaning`, `size`, `sha256`; the path its meaning
    allows; `size` and `sha256` both strings, or both null for a withheld snapshot."""
    if not isinstance(e, dict) or set(e) != {"path", "meaning", "size", "sha256"}:
        return False
    path, meaning, size, sha = e["path"], e["meaning"], e["size"], e["sha256"]
    rule = _MEANINGS.get(meaning) if isinstance(meaning, str) else None
    if not isinstance(path, str) or rule is None or not rule.fullmatch(path) or not _named(path):
        return False
    if not _real_period(path):
        return False
    if size is None and sha is None:
        return bool(meaning == "snapshot")
    return (
        isinstance(size, str)
        and _SIZE.fullmatch(size) is not None
        and int(size) <= MAX_PACK_BYTES
        and isinstance(sha, str)
        and _HASH.fullmatch(sha) is not None
    )


def _manifest_of(raw: bytes, kind: str, receipt_id: str) -> dict[str, Any] | None:
    """`manifest.json` in its exact form (§4.2): ASCII, the JCS of an object with exactly `schema`,
    `receipt_kind`, `receipt_id`, `audience` and `files`; the entries sorted by path with none
    twice; the audience's rules; and the expected receipt."""
    # A manifest has one array (`files`) and one object per entry besides its own, and its commas
    # are three inside each entry, one between entries and four in the object itself; no value of
    # it holds a comma. More is no manifest, and is refused before a parser builds a million empty
    # arrays or scalars.
    if (
        raw.count(b"[") != 1
        or raw.count(b"{") > _MAX_ENTRIES + 1
        or raw.count(b",") > 4 * (_MAX_ENTRIES + 1)
    ):
        return None
    try:
        text = raw.decode("ascii")
        doc = json.loads(text, object_pairs_hook=_pairs, parse_constant=_constant)
    except (ValueError, RecursionError):
        return None
    if not isinstance(doc, dict) or set(doc) != {
        "schema",
        "receipt_kind",
        "receipt_id",
        "audience",
        "files",
    }:
        return None
    files = doc["files"]
    if (
        doc["schema"] != EVIDENCE_PACK_MANIFEST_V1
        or doc["receipt_kind"] != kind
        or doc["receipt_id"] != receipt_id
        or doc["audience"] not in _AUDIENCES
        or not isinstance(files, list)
        or not all(_entry_ok(e) for e in files)
    ):
        return None
    if sum(int(e["size"]) for e in files if e["size"] is not None) > MAX_TOTAL_BYTES:
        return None
    paths = [e["path"] for e in files]
    withheld = [e["size"] is None for e in files]
    if paths != sorted(paths, key=lambda p: p.encode("ascii")) or len(set(paths)) != len(paths):
        return None
    if doc["audience"] == "public" and any(e["meaning"] in _PUBLIC_REFUSES for e in files):
        return None
    snapshots = [w for e, w in zip(files, withheld, strict=True) if e["meaning"] == "snapshot"]
    if (doc["audience"] == "private_withheld" and not all(snapshots)) or (
        doc["audience"] != "private_withheld" and any(withheld)
    ):
        return None
    if canonical_bytes(doc) != raw:
        return None
    return doc


def verify_evidence_pack(
    pack: bytes,
    jwks: Any,
    *,
    expected_kind: Literal["action", "verification"],
    expected_receipt_id: str,
    expected_issuer: str | None = LEVYRAIL_ISSUER,
) -> EvidencePackVerdict:
    """Checks an evidence pack's ZIP, list and list signature, off-line (ADR-034 §4.2, §4.4), with
    keys from outside the pack (`jwks`: a saved key set; never the pack's own `jwks.json`), for
    the receipt the caller expects. The steps, in order; the first failure is the result:

    1. the ZIP and `manifest.json`: `malformed`;
    2. `manifest.jws`, when there is one, as ADR-018 §6: `malformed`, `unknown_kid`,
       `invalid_signature`, `wrong_issuer`, `key_revoked`;
    3. the payload against the list (kind, id, audience, `files_sha256`, `file_count`):
       `manifest_mismatch`;
    4. each file against its entry, and no file beyond the list: `file_mismatch` (a file is read
       only if it is listed and its header size is the listed size: one that is read and is not
       what its headers say is `malformed` at step 1, any other is `file_mismatch`, damaged or not);
    5. `unsigned` (no `manifest.jws`), `valid` or `valid_key_retired`.

    Untrusted input never raises: each failure is one result. Raises ImportError when the optional
    `cryptography` package is missing (`pip install levyrail[verify]`)."""
    opened = _open_pack(pack) if isinstance(pack, bytes) else "not bytes"
    if isinstance(opened, str):
        return _bad(opened)
    try:
        raw = opened.get("manifest.json")
        signed = opened.get("manifest.jws")
        doc = (
            None
            if raw is None or len(raw) > MAX_PACK_BYTES
            else _manifest_of(raw, expected_kind, expected_receipt_id)
        )
        if doc is None or (signed is not None and len(signed) > MAX_PACK_BYTES):
            return _bad("manifest.json is missing or not the form")
    except _Unreadable:
        return _bad("manifest.json or manifest.jws cannot be read")
    audience: str = doc["audience"]
    listing: list[dict[str, Any]] = doc["files"]

    # A file is read only if it is listed and its header size is the listed size (ADR-034 §4.2); any
    # other is `file_mismatch` (below), damaged or not. A file that is read and is not what its
    # headers say is a refusal of the ZIP, so it comes before the signature.
    differs: str | None = None
    for e in listing:
        if e["size"] is None:
            continue
        size = int(e["size"])
        if opened.size(e["path"]) != size:
            differs = differs or e["path"]
            continue
        try:
            _, digest = opened.digest(e["path"], size)
        except _Unreadable:
            return _bad(f"{e['path']} is not what its ZIP headers say")
        if digest != e["sha256"]:
            differs = differs or e["path"]

    sig: SignatureVerdict | None = None
    if signed is not None:
        try:
            text = signed.decode("ascii")
        except UnicodeDecodeError:
            text = ""
        sig = _verify_jws(
            text,
            jwks,
            LEVYRAIL_ISSUER if expected_issuer is None else expected_issuer,
            typ=_TYP,
            max_jws=_MAX_JWS,
            check_payload=check_pack_payload,
            accept=lambda _: True,
        )
        if sig.result not in ("valid", "valid_key_retired"):
            return EvidencePackVerdict(sig.result, audience, sig)
        p = sig.payload
        if (
            p is None
            or (p["receipt_kind"], p["receipt_id"], p["audience"])
            != (expected_kind, expected_receipt_id, audience)
            or p["files_sha256"] != hashlib.sha256(canonical_bytes(listing)).hexdigest()
            or p["file_count"] != str(len(listing))
        ):
            return EvidencePackVerdict(
                "manifest_mismatch", audience, sig, problem="the list is not the signed one"
            )

    present = {n for n in opened.names if n not in _SIGNING}
    expected = {e["path"] for e in listing if e["size"] is not None}
    if present != expected:
        return EvidencePackVerdict(
            "file_mismatch", audience, sig, problem="the files are not the listed ones"
        )
    if differs is not None:
        return EvidencePackVerdict(
            "file_mismatch", audience, sig, problem=f"{differs} is not the listed file"
        )
    files = [e["path"] for e in listing if e["path"] in expected]
    if sig is None:
        return EvidencePackVerdict("unsigned", audience, files=files)
    return EvidencePackVerdict(sig.result, audience, sig, sig.payload, files)
