"""Off-line check of an evidence pack's list and signature (ADR-034 §4.2, §4.4), first layer: the
ZIP (bounded, no path that leaves it), `manifest.json` against the files, and `manifest.jws`
(`levyrail.evidence_pack.v1`, header `typ` `levyrail-pack+jws`) against the keys the caller holds.
The pack's own `jwks.json` is never read here: it could hold anyone's key (§4.4). No network.
Needs the optional `cryptography` package for the signature
(`pip install levyrail[verify]`).

What a `valid` result says: Levyrail's key signed exactly this list of files and every file is the
one listed. It says nothing about the receipt inside, and it does not date the list (§4.2): each
item's proof stays its own JWS and its own anchor."""

from __future__ import annotations

import hashlib
import json
import re
import zipfile
import zlib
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

#: The pack's size limit (§4.1), for the ZIP as sent and for what it holds once read.
MAX_PACK_BYTES = 25 * 1024 * 1024
_MAX_ENTRIES = 10_000
#: A 16 KiB payload (ADR-018 §2) with a 68-byte header and a 64-byte signature in base64url.
_MAX_JWS = 91 + 1 + 21846 + 1 + 86
_TYP = "levyrail-pack+jws"

#: The closed meanings of a listed file (§4.2).
MEANINGS = (
    "receipt_signature",
    "merkle_inclusion",
    "timestamp_token",
    "recheck_receipt",
    "confirmation",
    "evidence",
    "snapshot",
    "summary",
    "withheld",
)
_SEGMENT = r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}"
_NAME = re.compile(rf"{_SEGMENT}(?:/{_SEGMENT}){{0,5}}")
_SIZE = re.compile(r"0|[1-9][0-9]{0,15}")
_COUNT = re.compile(r"0|[1-9][0-9]{0,6}")
_SIGNING = ("manifest.json", "manifest.jws")

EvidencePackResult = Literal[
    "valid", "unsigned", "signature_not_trusted", "list_mismatch", "file_mismatch", "malformed"
]


@dataclass(frozen=True)
class EvidencePackVerdict:
    """`valid` only when the list is well formed, every listed file is present and exact, no other
    file is present, and `manifest.jws` verified with a trusted key and signs this very list.
    `unsigned` is a consistent pack whose signature is still pending. `payload` is the signed
    payload, only for `valid` and `list_mismatch` (a signature that counted); `files` the listed
    paths that are present."""

    result: EvidencePackResult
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
        _one_of(p["audience"], "$.audience", ("private", "public"))
        _text(p["files_sha256"], "$.files_sha256", _HASH)
        _text(p["file_count"], "$.file_count", _COUNT)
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


def _read_zip(data: bytes) -> dict[str, bytes] | str:
    """The entries by name, or why the ZIP is refused. Each entry is read to its declared size and
    no further, so a small file that expands is stopped."""
    if len(data) > MAX_PACK_BYTES:
        return "too large"
    try:
        z = zipfile.ZipFile(BytesIO(data))
        infos = z.infolist()
        if len(infos) > _MAX_ENTRIES:
            return "too many entries"
        if sum(i.file_size for i in infos) > MAX_PACK_BYTES:
            return "too large"
        out: dict[str, bytes] = {}
        for i in infos:
            mode = (i.external_attr >> 16) & 0o170000
            if (
                not _NAME.fullmatch(i.filename)
                or len(i.filename) > 255
                or i.filename in out
                or i.flag_bits & 0x1
                or i.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                or mode not in (0, 0o100000)
            ):
                return "an entry is not allowed"
            with z.open(i) as f:
                body = f.read(i.file_size + 1)
            if len(body) != i.file_size:
                return "an entry is not its declared size"
            out[i.filename] = body
        return out
    except (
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
    ):
        return "not a ZIP"


def _list_of(raw: bytes) -> list[dict[str, str]] | None:
    """The file list of `manifest.json`: `{"files": [...]}`, each entry with exactly `path`, `size`
    (a decimal string), `sha256` and `meaning`, or for `withheld` only `path` and `meaning`."""
    try:
        doc = json.loads(raw.decode("utf-8"), object_pairs_hook=_pairs, parse_constant=_constant)
    except (ValueError, RecursionError):
        return None
    files = doc.get("files") if isinstance(doc, dict) and set(doc) == {"files"} else None
    if not isinstance(files, list):
        return None
    seen: set[str] = set()
    for e in files:
        if not isinstance(e, dict) or e.get("meaning") not in MEANINGS:
            return None
        keys = (
            {"path", "meaning"}
            if e["meaning"] == "withheld"
            else {"path", "size", "sha256", "meaning"}
        )
        path = e.get("path")
        if set(e) != keys or not isinstance(path, str) or path in seen or path in _SIGNING:
            return None
        if not _NAME.fullmatch(path):
            return None
        if "size" in keys and (
            not isinstance(e["size"], str)
            or not _SIZE.fullmatch(e["size"])
            or not isinstance(e["sha256"], str)
            or not _HASH.fullmatch(e["sha256"])
        ):
            return None
        seen.add(path)
    return files


def verify_evidence_pack(
    pack: bytes, jwks: Any, *, expected_issuer: str | None = LEVYRAIL_ISSUER
) -> EvidencePackVerdict:
    """Checks an evidence pack's ZIP, list and list signature, off-line (ADR-034 §4.2, §4.4), in
    this order: the ZIP (`malformed`), `manifest.json` (`malformed`), the files against the list
    (`file_mismatch`), `manifest.jws` (`unsigned` when absent; `signature_not_trusted` unless it
    verifies as `valid` or `valid_key_retired` with a key of `jwks`, a key set from outside the
    pack), then the signed `files_sha256` and `file_count` against the list (`list_mismatch`).

    Untrusted input never raises: each failure is one result. Raises ImportError when the optional
    `cryptography` package is missing (`pip install levyrail[verify]`)."""
    entries = _read_zip(pack) if isinstance(pack, bytes) else "not bytes"
    if isinstance(entries, str):
        return _bad(entries)
    raw = entries.get("manifest.json")
    listing = None if raw is None else _list_of(raw)
    if listing is None:
        return _bad("manifest.json is missing or not the form")

    listed = {e["path"]: e for e in listing}
    present = {p for p in entries if p not in _SIGNING}
    expected = {p for p, e in listed.items() if e["meaning"] != "withheld"}
    if present != expected:
        return EvidencePackVerdict("file_mismatch", problem="the files are not the listed ones")
    for path in expected:
        e, body = listed[path], entries[path]
        if int(e["size"]) != len(body) or e["sha256"] != hashlib.sha256(body).hexdigest():
            return EvidencePackVerdict("file_mismatch", problem=f"{path} is not the listed file")
    files = [e["path"] for e in listing if e["path"] in expected]

    signed = entries.get("manifest.jws")
    if signed is None:
        return EvidencePackVerdict("unsigned", files=files)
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
        return EvidencePackVerdict("signature_not_trusted", signature=sig, files=files)
    if sig.payload is None:  # unreachable: a counted signature carries its payload
        return EvidencePackVerdict("signature_not_trusted", signature=sig, files=files)
    if sig.payload["files_sha256"] != hashlib.sha256(
        canonical_bytes(listing)
    ).hexdigest() or sig.payload["file_count"] != str(len(listing)):
        return EvidencePackVerdict(
            "list_mismatch",
            signature=sig,
            payload=sig.payload,
            files=files,
            problem="the list is not the one that was signed",
        )
    return EvidencePackVerdict("valid", signature=sig, payload=sig.payload, files=files)
