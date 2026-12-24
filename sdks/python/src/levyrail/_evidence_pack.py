"""Off-line check of an evidence pack's list and signature (ADR-034 §4.2 as amended on 24/12/2026,
§4.4): the ZIP (bounded, no path that leaves it), `manifest.json` in its exact form, `manifest.jws`
(`levyrail.evidence_pack.v1`, header `typ` `levyrail-pack+jws`) against the keys the caller holds,
the payload against the list, and every file against its entry. The pack's own `jwks.json` is never
read here: it could hold anyone's key (§4.4). No network. Needs the optional `cryptography` package
for the signature (`pip install levyrail[verify]`).

What a pass says: Levyrail's key signed exactly this list of files and every file is the one listed.
It says nothing about the receipt inside, and it does not date the list (§4.2): each item's proof
stays its own JWS and its own anchor. Each JWS in the pack keeps its own verifier."""

from __future__ import annotations

import datetime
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
        if p["receipt_kind"] == "verification" and p["audience"] == "public":
            raise _Bad("$.audience", "no public pack for a verification")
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


def _read_zip(data: bytes) -> dict[str, bytes] | str:
    """The entries by name, or why the ZIP is refused. Each entry is read to its declared size and
    no further, so a small file that expands is stopped. `zipfile` itself refuses a name that
    differs between the central directory and the local header."""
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
                not _named(i.filename)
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
        or (kind == "verification" and doc["audience"] == "public")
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
    entries = _read_zip(pack) if isinstance(pack, bytes) else "not bytes"
    if isinstance(entries, str):
        return _bad(entries)
    raw = entries.get("manifest.json")
    doc = None if raw is None else _manifest_of(raw, expected_kind, expected_receipt_id)
    if doc is None:
        return _bad("manifest.json is missing or not the form")
    audience: str = doc["audience"]
    listing: list[dict[str, Any]] = doc["files"]

    sig: SignatureVerdict | None = None
    signed = entries.get("manifest.jws")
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

    present = {n for n in entries if n not in _SIGNING}
    expected = {e["path"] for e in listing if e["size"] is not None}
    if present != expected:
        return EvidencePackVerdict(
            "file_mismatch", audience, sig, problem="the files are not the listed ones"
        )
    for e in listing:
        if e["size"] is None:
            continue
        body = entries[e["path"]]
        if int(e["size"]) != len(body) or e["sha256"] != hashlib.sha256(body).hexdigest():
            return EvidencePackVerdict(
                "file_mismatch", audience, sig, problem=f"{e['path']} is not the listed file"
            )
    files = [e["path"] for e in listing if e["path"] in expected]
    if sig is None:
        return EvidencePackVerdict("unsigned", audience, files=files)
    return EvidencePackVerdict(sig.result, audience, sig, sig.payload, files)
