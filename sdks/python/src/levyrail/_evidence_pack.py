"""Off-line check of an evidence pack's list and signature (ADR-034 §4.2 as amended on 24/12/2026,
§4.4): the ZIP (bounded, no path that leaves it), `manifest.json` in its exact form, `manifest.jws`
(`levyrail.evidence_pack.v1`, header `typ` `levyrail-pack+jws`) against the keys the caller holds,
the payload against the list, and every file against its entry. The pack's own `jwks.json` is never
read here: it could hold anyone's key (§4.4). No network. Needs the optional `cryptography` package
for the signature (`pip install levyrail[verify]`).

What a pass says: Levyrail's key signed exactly this list of files and every file is the one listed.
It says nothing about the receipt inside, it does not date the list, and it does not show that the
list is the latest: the payload has no time and no sequence, so an older pack still verifies (§4.2).
Each item's proof stays its own JWS and its own anchor. Each JWS in the pack keeps its own verifier."""

from __future__ import annotations

import datetime
import hashlib
import json
import re
import struct
import zipfile
import zlib
from collections.abc import Iterator
from dataclasses import dataclass
from io import BytesIO
from typing import Any, Literal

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
        _text(p["iss"], "$.iss", _ISSUER)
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
        name in ("README.txt", *_SIGNING)
        or (_PATH.fullmatch(name) is not None and ".." not in name)
    )


_EOCD = struct.Struct("<4s4H2LH")
_LOCAL = struct.Struct("<4s5H3L2H")
_CHUNK = 1 << 16


class _Pack:
    """An opened pack ZIP. Nothing is inflated until asked, and never past a limit the caller
    gives (ADR-034 §4.2: not past a listed size plus one byte, nor past 25 MiB)."""

    def __init__(self, zf: zipfile.ZipFile) -> None:
        self._zf = zf
        self.names: list[str] = [i.filename for i in zf.infolist()]

    def get(self, name: str, limit: int = MAX_PACK_BYTES) -> bytes | None:
        """The entry's bytes, at most `limit` + 1 of them; None when it is absent. Raises
        `_Unreadable` when it cannot be inflated."""
        if name not in self.names:
            return None
        out = bytearray()
        for chunk in self._chunks(name, limit):
            out += chunk
        return bytes(out)

    def digest(self, name: str, limit: int) -> tuple[int, str]:
        """Its length (read to `limit` + 1 at most) and sha256."""
        h, n = hashlib.sha256(), 0
        for chunk in self._chunks(name, limit):
            h.update(chunk)
            n += len(chunk)
        return n, h.hexdigest()

    def _chunks(self, name: str, limit: int) -> Iterator[bytes]:
        left = limit + 1
        try:
            with self._zf.open(name) as f:
                while left > 0:
                    chunk = f.read(min(_CHUNK, left))
                    if not chunk:
                        return
                    left -= len(chunk)
                    yield chunk
        except _READ_ERRORS as e:
            raise _Unreadable(name) from e


class _Unreadable(Exception):
    pass


_READ_ERRORS = (
    zipfile.BadZipFile,
    OSError,
    ValueError,
    NotImplementedError,
    RuntimeError,
    EOFError,
    zlib.error,
    OverflowError,
    KeyError,
    IndexError,
    struct.error,
)


def _has_zip64_extra(extra: bytes) -> bool:
    i = 0
    while i + 4 <= len(extra):
        tag, size = struct.unpack_from("<2H", extra, i)
        if tag == 0x0001:
            return True
        i += 4 + size
    return False


def _local_name_ok(data: bytes, i: zipfile.ZipInfo) -> bool:
    """The local header names the entry as the central directory does."""
    head = _LOCAL.unpack_from(data, i.header_offset)
    start = i.header_offset + _LOCAL.size
    return head[0] == b"PK\x03\x04" and data[start : start + head[9]] == i.filename.encode()


def _descriptor_ok(data: bytes, i: zipfile.ZipInfo) -> bool:
    """A data descriptor (flag bit 3) must give the central directory's sizes."""
    head = _LOCAL.unpack_from(data, i.header_offset)
    at = i.header_offset + _LOCAL.size + head[9] + head[10] + i.compress_size
    body = data[at : at + 16]
    if body[:4] == b"PK\x07\x08":
        body = body[4:]
    crc, csize, size = struct.unpack("<3L", body[:12])
    return (csize, size) == (i.compress_size, i.file_size) and crc == i.CRC


def _open_pack(data: bytes) -> _Pack | str:
    """The ZIP, or why it is refused (`malformed`): ADR-034 §4.2's list of refusals."""
    if len(data) > MAX_PACK_BYTES:
        return "too large"
    # the end record is the last 22 bytes: no archive comment, no byte after it, no ZIP64 locator
    if len(data) < _EOCD.size or data[-_EOCD.size : -_EOCD.size + 4] != b"PK\x05\x06":
        return "an archive comment or bytes after the end record"
    if data[-_EOCD.size - 20 : -_EOCD.size - 16] == b"PK\x06\x07":
        return "a ZIP64 record"
    try:
        zf = zipfile.ZipFile(BytesIO(data))
        infos = zf.infolist()
        if len(infos) > _MAX_ENTRIES:
            return "too many entries"
        seen: set[str] = set()
        for i in infos:
            mode = (i.external_attr >> 16) & 0o170000
            if (
                not _named(i.filename)
                or i.filename in seen
                or i.flag_bits & 0x41
                or i.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                or mode not in (0, 0o100000)
                or not _local_name_ok(data, i)
                or _has_zip64_extra(i.extra)
                or (i.flag_bits & 0x8 and not _descriptor_ok(data, i))
            ):
                return "an entry is not allowed"
            seen.add(i.filename)
        return _Pack(zf)
    except _READ_ERRORS:
        return "not a ZIP"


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
    4. each file against its entry, and no file beyond the list: `file_mismatch`;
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

    sig: SignatureVerdict | None = None
    if signed is not None:
        try:
            text = signed.decode("ascii")
        except UnicodeDecodeError:
            text = ""
        sig = _verify_jws(
            text[:-1] if text.endswith("\n") else text,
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
    for e in listing:
        if e["size"] is None:
            continue
        size = int(e["size"])
        try:
            n, digest = opened.digest(e["path"], size)
        except _Unreadable:
            n, digest = -1, ""
        if n != size or digest != e["sha256"]:
            return EvidencePackVerdict(
                "file_mismatch", audience, sig, problem=f"{e['path']} is not the listed file"
            )
    files = [e["path"] for e in listing if e["path"] in expected]
    if sig is None:
        return EvidencePackVerdict("unsigned", audience, files=files)
    return EvidencePackVerdict(sig.result, audience, sig, sig.payload, files)
