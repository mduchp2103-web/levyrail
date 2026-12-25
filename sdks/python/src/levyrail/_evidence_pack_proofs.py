"""What an evidence pack's own proofs say, each with its own verifier and its own result, whatever
the pack's (ADR-034 §4.2): the signatures of `receipt.jws` (one per line) and the anchor entries of
`anchors/<period>.json` against `anchors/<period>.root`. It runs only on a pack whose list and
files hold (`verify_evidence_pack`: `valid`, `valid_key_retired` or `unsigned`), with the same
trusted keys, and the confirmations of `confirmations/<uuid>.jws` (ADR-034 §3.3). No network, and
the timestamp token is not read (DSS's work, §4.4). Anchors are read for an action receipt's
signatures only: the entries of a verification and of a confirmation have their own schemas, which
this version does not check: such an entry is `not_checked`, not even for its form (a later layer
reads them, and then an entry that names no JWS of the pack is `malformed`)."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from typing import Any, Literal

from levyrail._anchor import _int, _json_part, verify_anchor_proof
from levyrail._canonical import canonical_bytes
from levyrail._confirmation import ConfirmationVerdict, verify_confirmation
from levyrail._evidence_pack import (
    EvidencePackVerdict,
    _open_pack,
    _Pack,
    _pairs,
    _Unreadable,
    verify_evidence_pack,
)
from levyrail._verify_receipt import (
    LEVYRAIL_ISSUER,
    SignatureVerdict,
    verify_receipt,
    verify_verification_receipt,
)

_MAX_LINES = 64
#: That many of the longest JWS (a confirmation's, 22036 characters), each with its line feed: a
#: file longer than this is one line that is not one (a bound of this library's: the TypeScript
#: verifier bounds the whole pack).
_MAX_LINES_BYTES = _MAX_LINES * (22036 + 1)
#: One anchor file: at most this many bytes, and at most this many objects and arrays in it (a few
#: kilobytes of ZIP inflate to millions of them, each costing work and a result); past either,
#: the file is one `too_many` (bounds of this module's, not the TypeScript verifier's).
_MAX_ANCHORS_BYTES = 4 * 1024 * 1024
_MAX_ANCHORS_NODES = 10_000
#: Anchor results over a whole pack; a file that would pass it is one `too_many`.
_MAX_ROWS = 4096
#: More entries than this in one file are `too_many` (ADR-034 §4.2: a receipt's `anchors[]` cap).
_MAX_ENTRIES = 1000
#: Proofs tried in all, over every anchor file of a pack: an entry costs one for each usable line of
#: `receipt.jws`, and the tries of a whole pack stop at this many (a bound of this module's, not of
#: the spec): the entries after that are `too_many` as well.
_MAX_TRIES = 64 * 64
#: The entry schemas of the other kinds of JWS in a pack (ADR-023 §4.1, amended): theirs are read by
#: their own verifiers, so here they are neither a pass nor a tamper.
_OTHER_SCHEMAS = ("levyrail.verification_anchor.v1", "levyrail.confirmation_anchor.v1")
_MAX_CONFIRMATION_JWS = 22036
_MAX_CONFIRMATION_FILE = _MAX_LINES * (_MAX_CONFIRMATION_JWS + 1)  # a JWS and a line feed, per line
_CONFIRMATION = re.compile(
    r"confirmations/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jws"
)
_ANCHORS = re.compile(r"anchors/([0-9]{4}-[0-9]{2}-[0-9]{2})\.json")
_PASSES = ("valid", "valid_key_retired", "unsigned")

PackAnchorResult = Literal[
    "included",
    "not_included",
    "malformed",
    "signature_not_valid",
    "period_mismatch",
    "root_mismatch",
    "no_root",
    "not_checked",
    "too_many",
]


@dataclass(frozen=True)
class PackAnchorCheck:
    """One entry of `anchors/<period>.json` (`index`): its proof against the pack's own signatures
    and the period's root file. `signature_index` is the line of `receipt.jws` it includes."""

    period: str
    index: int
    result: PackAnchorResult
    signature_index: int | None = None


@dataclass(frozen=True)
class PackConfirmationCheck:
    """One line of a `confirmations/<uuid>.jws`: its `verdict` for the id in its name, the receipt
    the pack is for and the trusted keys. A re-signing adds a line (ADR-034 §4.2), so a file has
    one check per line, in order. `status_not_checked` is on it: whether a later withdrawal exists
    is in the pack's other confirmations or the live list, never in this one's signature."""

    confirmation_id: str
    verdict: ConfirmationVerdict
    #: Whether this confirmation names the receipt content the pack holds: its `receipt_version`
    #: and `receipt_payload_sha256` (ADR-034 §3.3) are those of a signature of `receipt.jws` that
    #: verifies. `None` when it cannot be said: the confirmation is not valid, or no line of
    #: `receipt.jws` verifies. A `False` is a confirmation of other content, not a forgery.
    receipt_match: bool | None = None
    #: The line of the file this check is of, counted from 0.
    line: int = 0


@dataclass(frozen=True)
class EvidencePackProofs:
    """`pack` is the list's verdict. `signatures` has one result per line of `receipt.jws`,
    `anchors` one per entry and `confirmations` one per line of each `confirmations/<uuid>.jws`, by
    path; all three are None when the pack's list did not hold, and `anchors` is None for a
    verification pack."""

    pack: EvidencePackVerdict
    signatures: list[SignatureVerdict] | None = None
    anchors: list[PackAnchorCheck] | None = None
    confirmations: list[PackConfirmationCheck] | None = None


def _lines(raw: bytes | None) -> list[str | None]:
    """The lines of `receipt.jws`; a line that is not plain ASCII text is None."""
    if not raw:
        return []
    if len(raw) > _MAX_LINES_BYTES:
        return [None]
    try:
        text = raw.decode("ascii")
    except UnicodeDecodeError:
        return [None]
    lines = text.split("\n")
    if lines[-1] == "":
        lines.pop()
    if len(lines) > _MAX_LINES:
        return [None]
    return [line or None for line in lines]


def _signature(
    line: str | None, jwks: Any, kind: str, receipt_id: str, issuer: str | None
) -> SignatureVerdict:
    if line is None:
        return SignatureVerdict("malformed", None)
    if kind == "verification":
        return verify_verification_receipt(
            line, jwks, expected_verification_id=receipt_id, expected_issuer=issuer
        )
    v = verify_receipt(line, jwks, expected_issuer=issuer)
    said = v.payload if v.payload is not None else v.untrusted_payload
    if said is not None and said.get("action_id") != receipt_id:
        return SignatureVerdict("malformed", v.kid)
    return v


def _receipt_facts(signatures: list[SignatureVerdict]) -> set[tuple[int, str]]:
    """The (version, sha256 of the canonical payload) of each signature of the receipt that
    verifies; a re-signing gives the same pair (ADR-034 §3.3)."""
    return {
        (
            int(v.payload.get("receipt_version", 1)),
            hashlib.sha256(canonical_bytes(v.payload)).hexdigest(),
        )
        for v in signatures
        if v.payload is not None
    }


def _confirmation(
    cid: str,
    line_no: int,
    line: str | None,
    jwks: Any,
    kind: str,
    receipt_id: str,
    issuer: str | None,
    facts: set[tuple[int, str]],
) -> PackConfirmationCheck:
    # A blank line, a carriage return or a line past the longest JWS is no compact JWS, and
    # `verify_confirmation` refuses it as `malformed`.
    text = line if line is not None and len(line) <= _MAX_CONFIRMATION_JWS else ""
    v = verify_confirmation(text, jwks, expected_confirmation_id=cid, expected_issuer=issuer)
    said = v.payload if v.payload is not None else v.untrusted_payload
    if said is not None and (said["receipt_kind"], said["receipt_id"]) != (kind, receipt_id):
        return PackConfirmationCheck(cid, ConfirmationVerdict("malformed", v.kid), None, line_no)
    if v.payload is None or not facts:
        return PackConfirmationCheck(cid, v, None, line_no)
    named = (v.payload["receipt_version"], v.payload["receipt_payload_sha256"])
    return PackConfirmationCheck(cid, v, named in facts, line_no)


def _confirmations(
    cid: str,
    raw: bytes | None,
    jwks: Any,
    kind: str,
    receipt_id: str,
    issuer: str | None,
    facts: set[tuple[int, str]],
    room: int,
) -> list[PackConfirmationCheck]:
    """One check per line of the file, as `receipt.jws` has one result per line; a file that is
    empty, too long or not plain ASCII text is one `malformed` check, and so is one whose lines
    would take the pack past its `room` of confirmation results (`_MAX_ROWS` in all)."""
    if raw is not None and len(raw) > _MAX_CONFIRMATION_FILE:
        lines: list[str | None] = [None]
    else:
        lines = _lines(raw) or [None]
        if len(lines) > room:
            lines = [None]
    return [
        _confirmation(cid, i, line, jwks, kind, receipt_id, issuer, facts)
        for i, line in enumerate(lines)
    ]


def _no_constant(name: str) -> Any:
    raise ValueError(f"{name} is not JSON")


def _number(text: str) -> Any:
    """A JSON integer as JSON.parse reads it: one too long to be an int is a float (so not one)."""
    return int(text) if len(text) < 400 else float("inf")


def _entries_of(raw: bytes) -> list[Any] | Literal["malformed", "too_many"]:
    """The entries of an anchor file, or the one result of the whole file: as JSON.parse reads it
    (no NaN or Infinity, a repeated key refused), and what one number or one file may cost."""
    if len(raw) > _MAX_ANCHORS_BYTES or raw.count(b"[") + raw.count(b"{") > _MAX_ANCHORS_NODES:
        return "too_many"
    try:
        doc = json.loads(
            raw.decode("utf-8"),
            object_pairs_hook=_pairs,
            parse_int=_number,
            parse_constant=_no_constant,
        )
    except (ValueError, RecursionError):
        return "malformed"
    return doc if isinstance(doc, list) else "malformed"


#: The lines of `receipt.jws` an entry can name, by their labels: each distinct line once (two equal
#: lines are one leaf, as a tree holds it once), as (line index, line).
Pool = dict[tuple[str, int], list[tuple[int, str]]]


def _pool(lines: list[str | None]) -> Pool:
    """Read once, before any entry: an entry costs a lookup, not a decode of every line."""
    pool: Pool = {}
    seen: set[str] = set()
    for i, line in enumerate(lines):
        if line is None or line in seen:
            continue
        seen.add(line)
        labels = _labels(line)
        if labels is not None:
            pool.setdefault(labels, []).append((i, line))
    return pool


def _anchor(
    period: str,
    index: int,
    entry: Any,
    pool: Pool,
    root: bytes | None,
    tries: list[int],
) -> PackAnchorCheck:
    if isinstance(entry, dict) and entry.get("schema") in _OTHER_SCHEMAS:
        return PackAnchorCheck(period, index, "not_checked")
    # ADR-034 §4.2: the entry is checked against the JWS of the pack whose labels it names; an entry
    # that names none is malformed, and the one it names is the only one tried
    named = _labels_of(entry)
    usable = pool.get(named, []) if named is not None else []
    if not usable:
        return PackAnchorCheck(period, index, "malformed")
    if tries[0] < len(usable):
        return PackAnchorCheck(period, index, "too_many")
    tries[0] -= len(usable)
    seen: set[str] = set()
    for i, line in usable:
        proof = verify_anchor_proof(line, entry)
        seen.add(proof.result)
        if proof.result != "included":
            continue
        if proof.period != period:
            return PackAnchorCheck(period, index, "period_mismatch")
        if root is None:
            return PackAnchorCheck(period, index, "no_root")
        if root[:33].hex() != proof.root:
            return PackAnchorCheck(period, index, "root_mismatch")
        return PackAnchorCheck(period, index, "included", i)
    if "not_included" in seen:
        return PackAnchorCheck(period, index, "not_included")
    return PackAnchorCheck(period, index, "malformed")


def _holds(signatures: list[SignatureVerdict], index: int | None) -> bool:
    """The line an anchor proves has a signature that holds (ADR-023 §4.2: a caller checks both)."""
    return index is not None and signatures[index].result in ("valid", "valid_key_retired")


def _labels(jws: str) -> tuple[str, int] | None:
    """The labels an anchor entry points at in a receipt's JWS: its `kid` and `receipt_version`."""
    parts = jws.split(".")
    if len(parts) != 3:
        return None
    header, payload = _json_part(parts[0]), _json_part(parts[1])
    if not isinstance(header, dict) or not isinstance(payload, dict):
        return None
    kid, version = header.get("kid"), _int(payload.get("receipt_version"))
    return (kid, version) if isinstance(kid, str) and version is not None else None


def _labels_of(entry: Any) -> tuple[str, int] | None:
    if not isinstance(entry, dict):
        return None
    kid, version = entry.get("kid"), _int(entry.get("receipt_version"))
    return (kid, version) if isinstance(kid, str) and version is not None else None


def verify_evidence_pack_proofs(
    pack: bytes,
    jwks: Any,
    *,
    expected_kind: Literal["action", "verification"],
    expected_receipt_id: str,
    expected_issuer: str | None = LEVYRAIL_ISSUER,
) -> EvidencePackProofs:
    """Runs `verify_evidence_pack` first, then, only for a pack whose list holds, checks each line
    of `receipt.jws` (`verify_receipt`, or `verify_verification_receipt` for a verification; a
    signature for another receipt is `malformed`) and, for an action receipt, each anchor entry of
    each `anchors/<period>.json`: the leaf-to-root proof (ADR-023 §4.2) for one of the pack's
    signatures, the entry's period the file's, and its root the bytes of `anchors/<period>.root`.
    An anchor never turns an invalid signature into a valid one. Untrusted input never raises;
    ImportError without `levyrail[verify]`, as `verify_receipt`."""
    verdict = verify_evidence_pack(
        pack,
        jwks,
        expected_kind=expected_kind,
        expected_receipt_id=expected_receipt_id,
        expected_issuer=expected_issuer,
    )
    opened = _open_pack(pack) if verdict.result in _PASSES else None
    if not isinstance(opened, _Pack):
        return EvidencePackProofs(verdict)
    try:
        return _read_proofs(
            verdict, opened, jwks, expected_kind, expected_receipt_id, expected_issuer
        )
    except _Unreadable:  # unreachable for a pack whose files were just read, but never raise
        return EvidencePackProofs(verdict)


def _read_proofs(
    verdict: EvidencePackVerdict,
    opened: _Pack,
    jwks: Any,
    expected_kind: str,
    expected_receipt_id: str,
    expected_issuer: str | None,
) -> EvidencePackProofs:
    lines = _lines(opened.get("receipt.jws"))
    signatures = [
        _signature(line, jwks, expected_kind, expected_receipt_id, expected_issuer)
        for line in lines
    ]
    facts = _receipt_facts(signatures)
    confirmations: list[PackConfirmationCheck] = []
    for name in sorted(opened.names):
        if (m := _CONFIRMATION.fullmatch(name)) is None:
            continue
        confirmations += _confirmations(
            m.group(1),
            opened.get(name, _MAX_CONFIRMATION_FILE),
            jwks,
            expected_kind,
            expected_receipt_id,
            expected_issuer,
            facts,
            _MAX_ROWS - len(confirmations),
        )
    if expected_kind != "action":
        return EvidencePackProofs(verdict, signatures, None, confirmations)
    anchors: list[PackAnchorCheck] = []
    tries = [_MAX_TRIES]
    pool = _pool(lines)
    for name in sorted(opened.names):
        m = _ANCHORS.fullmatch(name)
        if m is None:
            continue
        period = m.group(1)
        found = _entries_of(opened.get(name) or b"") if len(anchors) < _MAX_ROWS else "too_many"
        root = opened.get(f"anchors/{period}.root")
        if not isinstance(found, list):
            anchors.append(PackAnchorCheck(period, 0, found))
            continue
        if len(found) > _MAX_ENTRIES or len(anchors) + len(found) > _MAX_ROWS:
            anchors.append(PackAnchorCheck(period, 0, "too_many"))
            continue
        for i, entry in enumerate(found):
            check = _anchor(period, i, entry, pool, root, tries)
            if check.result == "included" and not _holds(signatures, check.signature_index):
                check = PackAnchorCheck(period, i, "signature_not_valid", check.signature_index)
            anchors.append(check)
    return EvidencePackProofs(verdict, signatures, anchors, confirmations)
