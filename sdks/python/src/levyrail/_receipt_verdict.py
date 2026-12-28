"""The receipt-level verdict (ADR-018 §6 "The receipt-level verdict" and "Against a shown receipt"):
every entry of `signatures[]` is verified, the newest signed version decides, and its payload is
compared with what the receipt shows. The same steps, order and results as the TypeScript SDK
(packages/sdk-ts/src/receipt/verdict.ts and compare.ts), which the shared vectors of
tests/contract/fixtures/signed-receipts/receipts.json hold together. Off-line and pure: the JWKS is
an argument, no network, no clock. Untrusted input never raises.

JSON values are compared as JavaScript's `===` compares them after `JSON.parse`: `true` is never
the number 1, and `1.0` is the number 1."""

from __future__ import annotations

import re
from collections import Counter
from collections.abc import Hashable
from dataclasses import dataclass
from datetime import date
from typing import Any, Literal

from levyrail._canonical import canonical_bytes
from levyrail._receipt_anchors import (
    AnchoredSignatureResult,
    ReceiptAnchorsVerdict,
    _copy_whole,
    anchored_before_of,
    frozen_inputs,
)
from levyrail._receipt_payload import SIGNED_RECEIPT_V2
from levyrail._verify_receipt import LEVYRAIL_ISSUER, verify_receipt

ReceiptResult = Literal[
    "unsigned",
    "valid",
    "valid_key_retired",
    "key_revoked_anchored_before",
    "key_revoked",
    "unknown_kid",
    "invalid_signature",
    "malformed",
    "wrong_issuer",
    "payload_mismatch",
    "older_version_signed",
]

#: The fields `compare_receipt` reads, by the payload's names. When the signed payload has no
#: `target`, a shown host is unsigned (a generic action's host is not compared): a UI renders a
#: host as signed only from `verdict.payload["target"]`.
ComparedField = Literal[
    "schema",
    "action_id",
    "type",
    "snapshot.hash",
    "target.host",
    "undoes",
    "execution.status",
    "execution.closed_at",
    "verification.status",
    "verification.evidence_level",
    "verification.checks",
    "receipt_version",
]


@dataclass(frozen=True)
class Comparison:
    """`match`, or `payload_mismatch` with every field that differs, in the order they are read."""

    result: Literal["match", "payload_mismatch"]
    fields: tuple[ComparedField, ...] = ()


#: A result whose payload is the signed one for the compare of step 4.
SignedResult = Literal["valid", "valid_key_retired", "key_revoked_anchored_before"]


@dataclass(frozen=True)
class ReceiptVerdict:
    """The verdict for a whole receipt (ADR-018 §6).

    `valid` and `valid_key_retired` cover only the fields `compare_receipt` reads
    (`ComparedField`): a UI must not present anything else the receipt shows (cost, approval, the
    evidence link, extra fields of a check) as signed.

    - `receipt_version`: the version that decided; None for `unsigned`. Outside `valid`,
      `valid_key_retired`, `older_version_signed` and `payload_mismatch` it is the entry's unsigned
      label, which no signature covers.
    - `unsigned_reason`: the receipt's `unsigned_reason` when it is a string, else None.
    - `signed_result`: for `older_version_signed` and `payload_mismatch`, the deciding version's
      own result (`valid`, `valid_key_retired` or `key_revoked_anchored_before`).
    - `payload`: for `valid`, `valid_key_retired`, `key_revoked_anchored_before` and
      `older_version_signed`, the signed payload. Under `key_revoked_anchored_before` the key is
      revoked: show the result's own text (ADR-023 §4.3), never "valid".
    - `fields`: for `payload_mismatch`, the fields that differ.
    - `kid`: the `kid` of the entry whose result decided, when it has one.
    - `earlier_revoked`: set (True or False) on `valid`, `valid_key_retired` and
      `key_revoked_anchored_before` only; True when a version older than the deciding one has
      `key_revoked` or `key_revoked_anchored_before` as its best result (ADR-018 §7)."""

    result: ReceiptResult
    receipt_version: int | None
    unsigned_reason: str | None
    signed_result: SignedResult | None = None
    payload: dict[str, Any] | None = None
    fields: tuple[ComparedField, ...] | None = None
    kid: str | None = None
    earlier_revoked: bool | None = None


_PRIVATE = "levyrail.receipt.v1"
_PUBLIC = "levyrail.public_receipt.v1"

#: ADR-018 §6 step 3: the best result of a version wins, in this order.
_ORDER: tuple[AnchoredSignatureResult, ...] = (
    "valid",
    "valid_key_retired",
    "key_revoked_anchored_before",
    "key_revoked",
    "unknown_kid",
    "invalid_signature",
    "malformed",
    "wrong_issuer",
)
_MAX_SAFE_INTEGER = 2**53 - 1


class _Absent:
    """A member that is not there, which JSON `null` (None) is not."""

    def __repr__(self) -> str:
        return "ABSENT"


_ABSENT: Any = _Absent()


def _rank(r: AnchoredSignatureResult) -> int:
    """`invalid_signature`, `malformed` and `wrong_issuer` are equal: the first listed stands."""
    return min(_ORDER.index(r), 5)


def _at(x: Any, *path: str) -> Any:
    """The member at `path`, or `_ABSENT` once a step is not an object or lacks the key."""
    for k in path:
        if not isinstance(x, dict) or k not in x:
            return _ABSENT
        x = x[k]
    return x


def _is_number(x: Any) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool)


def _same_number(a: Any, b: Any) -> bool:
    """`a === b` for a JSON number `b`: a boolean is never a number."""
    return _is_number(a) and _is_number(b) and a == b


def _safe_integer(x: Any) -> int | None:
    """`Number.isSafeInteger`: an integral number within ±(2**53 - 1), as an int; else None."""
    if not _is_number(x):
        return None
    if isinstance(x, float) and not x.is_integer():
        return None
    n = int(x)
    return n if -_MAX_SAFE_INTEGER <= n <= _MAX_SAFE_INTEGER else None


_RFC3339 = re.compile(
    r"([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]+))?"
    r"(Z|([+-])([0-9]{2}):([0-9]{2}))"
)
_EPOCH = date(1970, 1, 1).toordinal()


def instant_ms(t: Any) -> int | None:
    """An RFC 3339 time as an instant in whole milliseconds since 1970, the digits after them
    dropped (the signer truncates, never rounds: migration 0116), or None when it is not one. A
    date or time that does not exist (30 February, hour 24, a second 60) is None, never moved to
    another day. Years 0001-0099 are read as written, as in the TypeScript SDK; year 0000 is None
    (datetime has no year 0)."""
    if not isinstance(t, str):
        return None
    m = _RFC3339.fullmatch(t)
    if m is None:
        return None
    year, month, day, hour, minute, second = (int(m.group(k)) for k in range(1, 7))
    ms = int((m.group(7) or "").ljust(3, "0")[:3])
    if year < 1 or hour > 23 or minute > 59 or second > 59:
        return None
    try:
        days = date(year, month, day).toordinal() - _EPOCH
    except ValueError:
        return None
    local = (((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + ms
    if m.group(8) == "Z":
        return local
    off_h, off_m = int(m.group(10)), int(m.group(11))
    if off_h > 23 or off_m > 59:
        return None
    offset = (off_h * 60 + off_m) * 60_000
    return local - offset if m.group(9) == "+" else local + offset


def _same_instant(a: Any, b: Any) -> bool:
    if a is None or b is None:
        return a is None and b is None
    x = instant_ms(a)
    return x is not None and x == instant_ms(b)


def _same_host(payload: dict[str, Any], shown: Any) -> bool:
    """Both absent is equal; present on one side only, or different, is not, with one exception
    decided from the verified payload alone: a payload with no `target` whose type is not
    `cms.publish_post` is a generic action, which signs no host (ADR-018a §2.5), so a host its
    receipt shows is unsigned and not compared."""
    target = payload.get("target")
    if isinstance(target, dict) and "host" in target:
        return isinstance(shown, str) and shown == target["host"]
    return shown is _ABSENT or payload.get("type") != "cms.publish_post"


def _same_undoes(signed: Any, shown: Any) -> bool:
    """`undoes` is in a v2 payload only; the receipt's `null` counts as absent."""
    if signed is _ABSENT:
        return shown is _ABSENT or shown is None
    return isinstance(shown, str) and shown == signed


def _shown_host(receipt: Any, is_public: bool) -> Any:
    """The public receipt's `target.host`, and the private receipt's `target.host` of a `cms_post`
    (ADR-018a §2.5). A generic target's `host` is the customer's own and counts as absent."""
    if is_public or _at(receipt, "target", "kind") == "cms_post":
        return _at(receipt, "target", "host")
    return _ABSENT


def _check_key(check: Any, result: Any, checked_at: Any) -> Hashable | None:
    ms = instant_ms(checked_at)
    if not isinstance(check, str) or not isinstance(result, str) or ms is None:
        return None
    return (check, result, ms)


def _signed_keys(checks: list[dict[str, Any]]) -> list[Hashable | None]:
    return [_check_key(c.get("check"), c.get("result"), c.get("checked_at")) for c in checks]


def _private_checks_match(receipt: Any, checks: list[dict[str, Any]]) -> bool:
    """The private receipt's checks are its verification results, as an exact multiset."""
    results = _at(receipt, "verification", "results")
    if not isinstance(results, list):
        return False
    shown = [_check_key(_at(r, "check"), _at(r, "result"), _at(r, "checked_at")) for r in results]
    if None in shown:
        return False
    return Counter(shown) == Counter(_signed_keys(checks))


def _public_checks_match(receipt: Any, checks: list[dict[str, Any]]) -> bool:
    """Each passing check the public receipt shows must be in the payload; it may hold more. A
    public receipt shows at least one passing check (spec §6.6): an absent or empty list claims a
    check without naming one (F4-13)."""
    shown = _at(receipt, "verification", "checks")
    # the server always shows them (`verification.checks`, at least one, spec §6.6): a page that
    # drops them claims a check without naming one
    if not isinstance(shown, list) or not shown:
        return False
    want = set(_signed_keys(checks))
    for c in shown:
        k = _check_key(_at(c, "check"), _at(c, "result"), _at(c, "checked_at"))
        if k is None or k not in want:
            return False
    return True


def compare_receipt(
    payload: dict[str, Any], receipt: Any, *, fixed_only: bool = False
) -> Comparison:
    """Compares a signed payload (as `verify_receipt` returns it) with a receipt as shown
    (ADR-018 §6), the private receipt (`levyrail.receipt.v1`) or the public one
    (`levyrail.public_receipt.v1`). Times are compared as instants at millisecond precision. A
    receipt of another shape is a mismatch on `schema`.

    With `fixed_only`, only what no later version can change is compared (ADR-018 §6 step 4,
    `unsigned_reason` set): `action_id`, `type`, `snapshot.hash`, `target.host`, `undoes`, and,
    under a final signed execution status (`SUCCEEDED`, `FAILED`), the execution status and
    `closed_at` where the receipt shows them."""
    schema = _at(receipt, "schema")
    if schema not in (_PRIVATE, _PUBLIC):
        return Comparison("payload_mismatch", ("schema",))
    is_public = schema == _PUBLIC
    fields: list[ComparedField] = []

    def differ(field: ComparedField, same: bool) -> None:
        if not same:
            fields.append(field)

    def same_text(shown: Any, signed: Any) -> bool:
        return isinstance(shown, str) and shown == signed

    differ("action_id", same_text(_at(receipt, "action_id"), payload["action_id"]))
    differ("type", same_text(_at(receipt, "type"), payload["type"]))
    differ(
        "snapshot.hash", same_text(_at(receipt, "snapshot", "hash"), payload["snapshot"]["hash"])
    )
    differ("target.host", _same_host(payload, _shown_host(receipt, is_public)))
    # Set when the action is created and never changed (ADR-020 §2.1): compared in both modes.
    undoes = payload.get("undoes", _ABSENT) if payload["schema"] == SIGNED_RECEIPT_V2 else _ABSENT
    differ("undoes", _same_undoes(undoes, _at(receipt, "undoes")))

    execution = _at(receipt, "execution")
    # A public receipt shows its execution and verification status for a managed
    # `cms.publish_post` (spec §6.6); on that type they must be there. A connector receipt (the
    # page shows a `provider` or a `verification.evidence_level`, ADR-037 §3) must show its
    # verification status, so that leaving it out cannot hide a signed `FAILED` (F4-13); its
    # execution is compared when shown, so an honest page from before the action finished stays
    # valid.
    shown_level = (
        _at(receipt, "verification", "evidence_level")
        if is_public
        else _at(receipt, "evidence_level")
    )
    cms = _at(receipt, "type") == "cms.publish_post"
    signed_execution = payload["execution"]
    # Whether a public page must show its verification status also depends on the signed status
    # (R6PY-1, ADR-018 §6): a signed status that is not `VERIFIED` must be shown, so that dropping
    # `provider`, the level and the status together cannot turn a signed `FAILED` into `valid`.
    # A shown execution is still compared, and an honest page from before the action finished may
    # leave it out.
    bad_verification = payload["verification"]["status"] != "VERIFIED"
    must_show_status = (
        cms
        or bad_verification
        or _at(receipt, "provider") is not _ABSENT
        or shown_level is not _ABSENT
    )
    shows_execution = not is_public or cms or execution is not _ABSENT
    final = signed_execution["status"] in ("SUCCEEDED", "FAILED")
    if shows_execution and (not fixed_only or final):
        differ("execution.status", same_text(_at(execution, "status"), signed_execution["status"]))
        closed_at = _at(execution, "closed_at")
        differ(
            "execution.closed_at",
            _same_instant(
                None if closed_at is _ABSENT else closed_at, signed_execution["closed_at"]
            ),
        )
    if not fixed_only:
        v = payload["verification"]
        status = _at(receipt, "verification", "status")
        if not is_public or must_show_status or status is not _ABSENT:
            differ("verification.status", same_text(status, v["status"]))
        # The one nullable signed field compared as text (ADR-018 §2): null equals null only. A
        # private receipt always shows it; a public one only on a connector receipt (ADR-037 §3),
        # and where a public page shows it, it is compared.
        level = v["evidence_level"]
        if not is_public or shown_level is not _ABSENT:
            differ(
                "verification.evidence_level",
                shown_level is None if level is None else same_text(shown_level, level),
            )
        checks = v["checks"]
        differ(
            "verification.checks",
            _public_checks_match(receipt, checks)
            if is_public
            else _private_checks_match(receipt, checks),
        )
        version = _at(receipt, "receipt_version")
        if version is not _ABSENT:
            differ("receipt_version", _same_number(version, payload["receipt_version"]))
    return Comparison("payload_mismatch", tuple(fields)) if fields else Comparison("match")


@dataclass(frozen=True)
class _Checked:
    version: int
    result: AnchoredSignatureResult
    kid: str | None
    payload: dict[str, Any] | None


def _best_of(xs: list[_Checked]) -> _Checked:
    """The best result of a version's entries (step 3); the first stands on a tie."""
    best = xs[0]
    for x in xs[1:]:
        if _rank(x.result) < _rank(best.result):
            best = x
    return best


def verify_receipt_signatures(
    receipt: Any,
    jwks: Any,
    *,
    expected_issuer: str | None = LEVYRAIL_ISSUER,
    anchors: ReceiptAnchorsVerdict | None = None,
) -> ReceiptVerdict:
    """The verdict for a whole receipt (ADR-018 §6): `unsigned` when `signatures` is empty or
    absent; otherwise the newest signed version's best result, then compared with the receipt.
    With `unsigned_reason` null or absent, the full `compare_receipt`; with any other value, only
    the fields no later version can change, and `older_version_signed` when they match.

    `receipt` is a decoded JSON value (`json.loads` output): a mapping that is not a `dict` reads
    as not an object, so its signatures are not found. Untrusted input never raises. Raises
    ImportError without `levyrail[verify]`, as
    `verify_receipt` does.

    `anchors`: what `verify_receipt_anchors` returned for this same receipt and JWKS object. With
    it, a revoked key's signature whose payload was anchored before the key's `untrusted_from` is
    `key_revoked_anchored_before` (ADR-023 §4.3); without it, that signature stays `key_revoked`.
    Any other value raises TypeError."""
    # one private copy at entry, which the whole verdict reads: caller code running meanwhile
    # (another thread) cannot change it (Codex CX15-1664). A value that cannot be copied reads as
    # out of form; in the signatures, the anchors or the JWKS, nothing is then raised.
    r, _ = _copy_whole(receipt)
    j, _ = _copy_whole(jwks)
    raised = (
        ()
        if anchors is None
        else anchored_before_of(
            anchors,
            receipt,
            jwks,
            expected_issuer,
            # an unreadable value inside the parts a raise rests on stays unreadable in this copy
            inputs=frozen_inputs(r, j),
        )
    )
    return _verdict_with(r, j, expected_issuer, raised)


def _verdict_with(
    receipt: Any, jwks: Any, expected_issuer: str | None, raised: tuple[bool, ...]
) -> ReceiptVerdict:
    """The verdict with `raised[i]` saying whether entry i of `signatures[]` was anchored before
    its key's `untrusted_from`. Private: the shared vectors give `raised` as the on-chain result
    (ADR-018 §9 item 4); a caller passes `verify_receipt_anchors`'s result instead."""
    own = receipt if isinstance(receipt, dict) else {}
    raw_reason = own.get("unsigned_reason", _ABSENT)
    reason = raw_reason if isinstance(raw_reason, str) else None
    # Any value but null or absent means the content shown is not the signed one (step 4).
    fixed_only = raw_reason is not None and raw_reason is not _ABSENT
    entries = own.get("signatures", _ABSENT)
    if entries is _ABSENT or (isinstance(entries, list) and len(entries) == 0):
        return ReceiptVerdict("unsigned", None, reason)
    malformed_all = ReceiptVerdict("malformed", None, reason)
    if not isinstance(entries, list) or len(entries) > 1000:
        return malformed_all

    checked: list[_Checked] = []
    for i, e in enumerate(entries):
        if not isinstance(e, dict):
            return malformed_all
        version = _safe_integer(e.get("receipt_version"))
        if version is None or version < 1:
            return malformed_all
        jws = e.get("jws")
        v = verify_receipt(
            jws if isinstance(jws, str) else "", jwks, expected_issuer=expected_issuer
        )
        said = v.payload if v.payload is not None else v.untrusted_payload
        # Step 2: the labels must be the JWS's own, and the payload the receipt's action.
        label_kid = e.get("kid", _ABSENT)
        labels_differ = (
            label_kid is _ABSENT
            or label_kid != v.kid
            or (
                said is not None
                and (
                    said["receipt_version"] != version
                    or not isinstance(own.get("action_id"), str)
                    or said["action_id"] != own["action_id"]
                )
            )
        )
        # ADR-023 §4.3: a revoked key's signature anchored before the key was at risk
        before = not labels_differ and v.result == "key_revoked" and i < len(raised) and raised[i]
        result: AnchoredSignatureResult = (
            "malformed" if labels_differ else "key_revoked_anchored_before" if before else v.result
        )
        payload = None if labels_differ else v.untrusted_payload if before else v.payload
        checked.append(_Checked(version, result, v.kid, payload))

    # Step 3: the newest version decides; within it the best result wins.
    newest = max(c.version for c in checked)
    mine = [c for c in checked if c.version == newest]
    best = _best_of(mine)

    def verdict(result: ReceiptResult, **more: Any) -> ReceiptVerdict:
        return ReceiptVerdict(result, newest, reason, kid=best.kid, **more)

    signed = [c.payload for c in mine if c.payload is not None]
    if not signed:
        return verdict(best.result)
    first = signed[0]
    # Every entry counted as valid in one version carries byte-identical payloads.
    first_bytes = canonical_bytes(first)
    if any(canonical_bytes(p) != first_bytes for p in signed[1:]):
        return verdict("malformed")
    signed_result: SignedResult = (
        "valid"
        if best.result == "valid"
        else "valid_key_retired"
        if best.result == "valid_key_retired"
        else "key_revoked_anchored_before"
    )

    # Step 4: compare with the receipt shown.
    comparison = compare_receipt(first, receipt, fixed_only=fixed_only)
    if comparison.result == "payload_mismatch":
        return verdict("payload_mismatch", signed_result=signed_result, fields=comparison.fields)
    if fixed_only:
        return verdict("older_version_signed", signed_result=signed_result, payload=first)
    older = {c.version for c in checked if c.version < newest}
    earlier_revoked = any(
        _best_of([c for c in checked if c.version == n]).result
        in ("key_revoked", "key_revoked_anchored_before")
        for n in older
    )
    return verdict(signed_result, payload=first, earlier_revoked=earlier_revoked)
