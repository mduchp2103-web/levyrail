"""What an evidence pack's own proofs say, each with its own verifier and its own result, whatever
the pack's (ADR-034 §4.2): the signatures of `receipt.jws` (one per line), the confirmations of
`confirmations/<uuid>.jws` (one result per line, ADR-034 §3.3) and the anchor entries of
`anchors/<period>.json` against `anchors/<period>.root`. It runs only on a pack whose list and
files hold (`verify_evidence_pack`: `valid`, `valid_key_retired` or `unsigned`), with the same
trusted keys. No network, and the timestamp token is not read (DSS's work, §4.4). Each anchor entry
is read by its own schema (receipt, verification, confirmation) against the JWS of the pack of
that kind."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from typing import Any, Literal

from levyrail._anchor import (
    _MAX_JWS,
    AnchorKind,
    _int,
    _json_part,
    _parse_entry,
    verify_anchor_proof,
)
from levyrail._canonical import canonical_bytes
from levyrail._confirmation import _MAX_CONFIRMATION_JWS, ConfirmationVerdict, verify_confirmation
from levyrail._evidence_pack import (
    EvidencePackVerdict,
    _open_pack,
    _Pack,
    _Unreadable,
    verify_evidence_pack,
)
from levyrail._verify_receipt import (
    LEVYRAIL_ISSUER,
    SignatureVerdict,
    verify_receipt,
    verify_verification_receipt,
)

#: The bounds over one pack (ADR-034 §4.2, amended 25/12/2026, as the TypeScript verifier's): a few
#: kilobytes of ZIP can inflate to millions of lines or objects, each costing work and a result.
#: What is past a bound is never called checked. The bytes of all JWS files read, and of all anchor
#: files read:
_MAX_BYTES = 4 * 1024 * 1024
#: The lines of all JWS files, the entries of all anchor files, and the proofs tried:
_MAX_WORK = 2000
#: Objects and arrays in one anchor file: 1000 entries, each with its path and four chains, fit.
_MAX_FILE_NODES = 10_000
#: More entries than this in one file are `too_many` (ADR-034 §4.2: a receipt's `anchors[]` cap).
_MAX_ENTRIES = 1000
#: A compact JWS as a whole (`fullmatch`: `$` would also match before a final newline). Only such
#: a line has labels, so only such a line can be named by an entry or cost a proof tried (§4.2).
_COMPACT = re.compile(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")
_CONFIRMATION = re.compile(
    r"confirmations/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jws"
)
_RECHECK = re.compile(r"rechecks/[^/]+/receipt\.jws")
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
    """One entry of `anchors/<period>.json` (`index`): its proof against the pack's own JWS of the
    kind its schema names and the period's root file. `signature_index` is the line it includes, in
    `receipt.jws` or, for a confirmation entry (`confirmation_id` is then its id), in that
    confirmation's file."""

    period: str
    index: int
    result: PackAnchorResult
    signature_index: int | None = None
    confirmation_id: str | None = None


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
    path; all three are None when the pack's list did not hold. `not_checked` names the files of the
    list whose content nothing here checked, or not all of it, sorted: `receipt.json` (against the
    signatures: `verify_receipt_signatures` does that), `jwks.json`, timestamp tokens, evidence, the
    summary, re-checks, a JWS or anchor file over a bound, a JWS file that is not ASCII, an anchor
    file with an entry that was not checked, and a period's root no entry used. It is None when the
    list did not hold (ADR-034 §4.2)."""

    pack: EvidencePackVerdict
    signatures: list[SignatureVerdict] | None = None
    anchors: list[PackAnchorCheck] | None = None
    confirmations: list[PackConfirmationCheck] | None = None
    not_checked: list[str] | None = None


@dataclass
class _Budget:
    """What is left to read: bytes, and units of work (lines, entries, proofs)."""

    bytes: int = _MAX_BYTES
    work: int = _MAX_WORK


def _lines_of(raw: bytes, left: _Budget) -> list[str | None] | Literal["too_many", "not_ascii"]:
    """One entry per line of a JWS file; None for a blank line. A file with more lines than the
    work left is `too_many`; a file that is not ASCII text is `not_ascii` (one bad line, and no
    entry is checked against it: it may have held the entry's JWS)."""
    if not raw:
        return []
    count = raw.count(b"\n") + (0 if raw.endswith(b"\n") else 1)
    if count > left.work:
        return "too_many"
    left.work -= count
    try:
        text = raw.decode("ascii")
    except UnicodeDecodeError:
        return "not_ascii"
    return [line or None for line in text.split("\n")[:count]]


def _read(opened: _Pack, name: str, left: _Budget) -> bytes | Literal["too_many"] | None:
    """A file's bytes (None when the pack has none), `too_many` when it is over what is left."""
    body = opened.get(name, left.bytes)
    if body is None:
        return None
    if len(body) > left.bytes:
        return "too_many"
    left.bytes -= len(body)
    return body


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
    # `verify_confirmation` refuses it as `malformed` (it holds the bound itself).
    v = verify_confirmation(line or "", jwks, expected_confirmation_id=cid, expected_issuer=issuer)
    said = v.payload if v.payload is not None else v.untrusted_payload
    if said is not None and (said["receipt_kind"], said["receipt_id"]) != (kind, receipt_id):
        return PackConfirmationCheck(cid, ConfirmationVerdict("malformed", v.kid), None, line_no)
    if v.payload is None or not facts:
        return PackConfirmationCheck(cid, v, None, line_no)
    named = (v.payload["receipt_version"], v.payload["receipt_payload_sha256"])
    return PackConfirmationCheck(cid, v, named in facts, line_no)


def _no_constant(name: str) -> Any:
    raise ValueError(f"{name} is not JSON")


def _number(text: str) -> Any:
    """A JSON integer as JSON.parse reads it: one too long to be an int is a float (so not one)."""
    return int(text) if len(text) < 400 else float("inf")


def _entries_of(raw: bytes, left: _Budget) -> list[Any] | Literal["malformed", "too_many"]:
    """The entries of an anchor file, or the one result of the whole file: as JSON.parse reads it
    (no NaN or Infinity, a repeated key refused), and what one number or one file may cost."""
    if raw.count(b"[") + raw.count(b"{") > _MAX_FILE_NODES:
        return "too_many"
    repeated = False

    def members(items: list[tuple[str, Any]]) -> dict[str, Any]:
        nonlocal repeated
        repeated = repeated or len({k for k, _ in items}) != len(items)
        return dict(items)

    try:
        doc = json.loads(
            raw.decode("utf-8"),
            object_pairs_hook=members,
            parse_int=_number,
            parse_constant=_no_constant,
        )
    except (ValueError, RecursionError):
        return "malformed"
    if not isinstance(doc, list):
        return "malformed"
    if len(doc) > _MAX_ENTRIES or len(doc) > left.work:
        return "too_many"
    if repeated:  # JSON.parse would merge them: a bound comes first, as in the TypeScript verifier
        return "malformed"
    left.work -= len(doc)
    return doc


#: The lines of `receipt.jws` an entry can name, by their labels: each distinct line once (two equal
#: lines are one leaf, as a tree holds it once), as (line index, line).
Pool = dict[tuple[Any, ...], list[tuple[int, str]]]


def _pool(lines: list[str | None], kind: AnchorKind) -> Pool:
    """Read once, before any entry: an entry costs a lookup, not a decode of every line."""
    pool: Pool = {}
    seen: set[str] = set()
    for i, line in enumerate(lines):
        if line is None or line in seen:
            continue
        seen.add(line)
        labels = _labels(line, kind)
        if labels is not None:
            pool.setdefault(labels, []).append((i, line))
    return pool


#: The results that say something of the period's root file, and those of an entry that nothing
#: here checked (the same sets as the TypeScript verifier's).
_USES_ROOT = frozenset({"included", "signature_not_valid", "root_mismatch"})
_UNCHECKED = frozenset({"not_checked", "too_many"})

_KIND_OF_SCHEMA: dict[str, AnchorKind] = {
    "levyrail.receipt_anchor.v1": "receipt",
    "levyrail.verification_anchor.v1": "verification",
    "levyrail.confirmation_anchor.v1": "confirmation",
}


def _anchor(
    period: str,
    index: int,
    entry: Any,
    own: AnchorKind,
    own_pool: Pool | None,
    confirmation_pools: dict[str, Pool | None],
    rechecks: bool,
    root: str | None,
    tries: _Budget,
) -> PackAnchorCheck:
    """One entry, against the JWS of the pack whose kind its schema names (ADR-023 §4.2; ADR-034
    §4.2): the lines of `receipt.jws` (`own`: a receipt or a verification) or those of the
    confirmation its `confirmation_id` names. An entry that is not one, or that names no JWS of
    the pack, is `malformed`; one that may belong to a JWS not read here (a file over a bound, or
    a verification's entry beside re-check receipts) and proves none that was read is
    `not_checked`. A pool of None is a JWS file that was not read."""
    schema = entry.get("schema") if isinstance(entry, dict) else None
    kind = _KIND_OF_SCHEMA.get(schema) if isinstance(schema, str) else None
    if kind is None or _parse_entry(entry, kind) is None:
        return PackAnchorCheck(period, index, "malformed")
    cid: str | None = None
    pool: Pool | None = {}
    unread = False
    if kind == "confirmation":
        said = entry["confirmation_id"]
        if said in confirmation_pools:
            cid, pool = said, confirmation_pools[said]
            unread = pool is None
    else:
        if kind == own:
            pool = own_pool
            unread = pool is None
        if kind == "verification" and rechecks:
            unread = True  # a re-check receipt is a verification, signed by the same key
    # ADR-034 §4.2: the entry is checked against the JWS of the pack whose kind and labels it names,
    # and that is the only one tried
    named = _labels_of(entry, kind)
    usable = (pool or {}).get(named, []) if named is not None else []
    if len(usable) > tries.work:
        return PackAnchorCheck(period, index, "too_many", None, cid)
    tries.work -= len(usable)
    result: PackAnchorResult = "malformed"
    for i, line in usable:
        proof = verify_anchor_proof(line, entry, kind=kind)
        if proof.result == "not_included":
            result = "not_included"
        if proof.result != "included":
            continue
        if proof.period != period:
            return PackAnchorCheck(period, index, "period_mismatch", None, cid)
        if root is None:
            return PackAnchorCheck(period, index, "no_root", None, cid)
        if root != proof.root:
            return PackAnchorCheck(period, index, "root_mismatch", None, cid)
        return PackAnchorCheck(period, index, "included", i, cid)
    # none of the JWS read here is its leaf, but one that was not read may be
    return PackAnchorCheck(period, index, "not_checked" if unread else result, None, cid)


def _labels(jws: str, kind: AnchorKind) -> tuple[Any, ...] | None:
    """What an anchor entry of `kind` points at in a JWS (ADR-023 §4.1): `kid` and
    `receipt_version` of a receipt, `kid` of a verification, `confirmation_id` and `kid` of a
    confirmation."""
    if _COMPACT.fullmatch(jws) is None:  # a line that is no compact JWS has no labels
        return None
    if len(jws) > (_MAX_JWS if kind == "receipt" else _MAX_CONFIRMATION_JWS):
        return None  # nor has one longer than the longest JWS of its kind (TypeScript's jwsLabels)
    parts = jws.split(".")
    header, payload = _json_part(parts[0]), _json_part(parts[1])
    if not isinstance(header, dict) or not isinstance(payload, dict):
        return None
    kid = header.get("kid")
    if not isinstance(kid, str):
        return None
    if kind == "verification":
        return (kid,)
    if kind == "confirmation":
        cid = payload.get("confirmation_id")
        return (cid, kid) if isinstance(cid, str) else None
    version = _int(payload.get("receipt_version"))
    return (kid, version) if version is not None else None


def _labels_of(entry: Any, kind: AnchorKind | None) -> tuple[Any, ...] | None:
    if not isinstance(entry, dict) or kind is None:
        return None
    kid = entry.get("kid")
    if not isinstance(kid, str):
        return None
    if kind == "verification":
        return (kid,)
    if kind == "confirmation":
        cid = entry.get("confirmation_id")
        return (cid, kid) if isinstance(cid, str) else None
    version = _int(entry.get("receipt_version"))
    return (kid, version) if version is not None else None


def _holds(
    check: PackAnchorCheck,
    signatures: list[SignatureVerdict],
    confirmations: list[PackConfirmationCheck],
) -> bool:
    """The line an anchor proves has a signature that holds (ADR-023 §4.2: a caller checks both)."""
    at = check.signature_index
    if at is None:
        return False
    if check.confirmation_id is None:
        return signatures[at].result in ("valid", "valid_key_retired")
    return any(
        c.confirmation_id == check.confirmation_id
        and c.line == at
        and c.verdict.result in ("valid", "valid_key_retired")
        for c in confirmations
    )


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
    signature for another receipt is `malformed`) and each anchor entry of each
    `anchors/<period>.json`, by its own schema (receipt, verification, confirmation): the
    leaf-to-root proof (ADR-023 §4.2) for a JWS of the pack of that kind whose labels it names, the
    entry's period the file's, and its root the bytes of `anchors/<period>.root`; an entry that
    names no JWS of the pack is `malformed`.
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
    jws_left = _Budget()

    checked: set[str] = set()

    def jws_lines(name: str) -> list[str | None] | Literal["too_many", "not_ascii"]:
        raw = _read(opened, name, jws_left)
        read = raw if isinstance(raw, str) else _lines_of(raw or b"", jws_left)
        if not isinstance(read, str):
            checked.add(name)
        return read

    read_own = jws_lines("receipt.jws")
    lines: list[str | None] = [None] if isinstance(read_own, str) else read_own
    signatures = [
        _signature(line, jwks, expected_kind, expected_receipt_id, expected_issuer)
        for line in lines
    ]
    facts = _receipt_facts(signatures)
    confirmations: list[PackConfirmationCheck] = []
    confirmation_pools: dict[str, Pool | None] = {}
    for name in sorted(opened.names):
        m = _CONFIRMATION.fullmatch(name)
        if m is None:
            continue
        cid = m.group(1)
        read = jws_lines(name)
        # an empty file, or one over a bound, is one bad line
        shown: list[str | None] = [None] if isinstance(read, str) or not read else read
        for i, line in enumerate(shown):
            confirmations.append(
                _confirmation(
                    cid, i, line, jwks, expected_kind, expected_receipt_id, expected_issuer, facts
                )
            )
        confirmation_pools[cid] = None if isinstance(read, str) else _pool(read, "confirmation")
    own: AnchorKind = "receipt" if expected_kind == "action" else "verification"
    has_rechecks = any(_RECHECK.fullmatch(name) for name in opened.names)
    own_pool = None if isinstance(read_own, str) else _pool(lines, own)
    anchors: list[PackAnchorCheck] = []
    anchors_left = _Budget()
    tries = _Budget()
    for name in sorted(opened.names):
        m = _ANCHORS.fullmatch(name)
        if m is None:
            continue
        period = m.group(1)
        raw = _read(opened, name, anchors_left)
        found = "too_many" if isinstance(raw, str) else _entries_of(raw or b"", anchors_left)
        if not isinstance(found, list):
            if found != "too_many":
                checked.add(name)
            anchors.append(PackAnchorCheck(period, 0, found))
            continue
        # a root file that is not 32 bytes is no root: "" equals none
        root_bytes = opened.get(f"anchors/{period}.root", 32)
        root = None if root_bytes is None else root_bytes.hex() if len(root_bytes) <= 32 else ""
        here: list[str] = []
        for i, entry in enumerate(found):
            check = _anchor(
                period, i, entry, own, own_pool, confirmation_pools, has_rechecks, root, tries
            )
            if check.result == "included" and not _holds(check, signatures, confirmations):
                check = PackAnchorCheck(
                    period, i, "signature_not_valid", check.signature_index, check.confirmation_id
                )
            anchors.append(check)
            here.append(check.result)
        if any(result in _USES_ROOT for result in here):
            checked.add(f"anchors/{period}.root")
        if not any(result in _UNCHECKED for result in here):
            checked.add(name)
    not_checked = sorted(path for path in verdict.files or [] if path not in checked)
    return EvidencePackProofs(verdict, signatures, anchors, confirmations, not_checked)
