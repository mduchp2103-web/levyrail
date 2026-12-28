"""What the model reads, and the small values a call is built from (docs/adr/ADR-033 §2.3 to §2.5).

The wording is fixed here, one template per verdict and per ``NOT_CHECKED`` reason, so that every
framework says the same (the TypeScript core reads the same cases from
``tests/data/verify-after-lines.json``). Nothing here holds customer content: a line carries the
type, the verdict, a phrase from a closed table and the verification id, and a code that the
server sends is shown only if it has the shape of a code.
"""

from __future__ import annotations

import hashlib
import math
import re
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from levyrail._canonical import canonical_bytes

#: ADR-032 §3.3: the five verdicts the server writes.
VERDICTS = ("VERIFIED", "MISMATCH", "NOT_FOUND", "PENDING", "UNVERIFIABLE")

#: ADR-033 §2.3: the reasons a call has no verdict. The table is closed.
NOT_CHECKED_REASONS = (
    "tool_failed",
    "map_error",
    "levyrail_unavailable",
    "unauthorized",
    "rejected",
    "quota_exceeded",
    "rate_limited",
)

#: ADR-032 §3.2: the values of ``external.source``.
SOURCES = (
    "api",
    "mcp",
    "n8n",
    "sdk_ts",
    "sdk_python",
    "x402",
    "langchain",
    "openai_agents",
    "vercel_ai",
    "claude_agent_sdk",
    "other",
)

#: ADR-032 §3.3, the codes a judge gives, in words. Any other code gets ``_UNKNOWN`` below.
_PHRASES: dict[str, str] = {
    # MISMATCH: the first failing check
    "title": "the title differs at the source",
    "status": "the status differs at the source",
    "text": "the text differs at the source",
    "properties": "the properties differ at the source",
    "wrong_parent": "the parent differs at the source",
    "author": "the author differs at the source",
    "amount": "the amount differs at the source",
    "currency": "the currency differs at the source",
    # NOT_FOUND
    "item_not_found": "the connected account cannot see the object at the source",
    "page_not_found": "the connected account cannot see the object at the source",
    "reported_not_in_channel": "the connected account cannot see the object at the source",
    "reported_not_in_payment": "the connected account cannot see the object at the source",
    # PENDING
    "pending": "the source has not settled it yet",
    "not_published": "it is not published yet",
    "provider_unavailable": "the source was not available to read",
    # UNVERIFIABLE
    "object_older_than_token": "the object was made before this call",
    "same_second_as_token": "the object's time cannot be told apart from the call's",
    "ambiguous": "more than one object matches",
    "read_truncated": "the read was cut short",
    "list_truncated": "the list read was cut short",
    "reported_missing": "the reported object is missing",
    "malformed": "the source's answer could not be read",
    "invalid_plan": "the check could not be planned",
    "account_mismatch": "the account does not match",
    "scope_missing": "the connected account lacks read access",
    "no_unpublish_event": "the source gives no event for this check",
    "no_credential": "no connected account could read it",
    "read_failed": "the read failed",
    "credential_can_write": "the connected account can write, so Levyrail did not read with it",
    "payload_gone": "the claim was no longer stored",
}

_REASON_PHRASES: dict[str, str] = {
    "tool_failed": "the tool failed, so there is nothing to check",
    "map_error": "the check could not be built from the tool's arguments",
    "levyrail_unavailable": "Levyrail could not be reached",
    "unauthorized": "the Levyrail key was refused",
    "quota_exceeded": "the verification quota is spent",
    "rate_limited": "too many requests were sent, so Levyrail did not check it yet",
}

_FIX_MISMATCH = "Correct it with an update tool, or report it as not done."
_CODE = re.compile(r"[a-z][a-z0-9_]{0,63}")
# The API's words for a fault, letters and underscores only: no key, token or id has this shape.
_WORD = re.compile(r"[a-z]{1,20}(?:_[a-z]{1,20}){0,5}")
_ID = re.compile(r"[0-9A-Za-z][0-9A-Za-z_-]{0,63}")
_TRACE = re.compile(r"[0-9a-f]{32}")


@dataclass(frozen=True)
class Outcome:
    """One call's state: a verdict, ``READING`` or ``NOT_CHECKED`` (ADR-033 §2.3)."""

    state: str
    verification_id: str | None = None
    #: The judge's code that decided, as the server sent it.
    code: str | None = None
    #: The first failing check of a ``MISMATCH``.
    failed: str | None = None
    #: Of ``NOT_CHECKED``: one of ``NOT_CHECKED_REASONS``.
    reason: str | None = None
    #: Of ``NOT_CHECKED`` / ``rejected``: the HTTP status and problem code of the refusal.
    status: int | None = None
    #: Of ``NOT_CHECKED`` / ``rejected``: what is wrong, when the API named it by a word.
    detail: str | None = None


def safe_code(value: object) -> str | None:
    """A code from the server, only if it has the shape of one: a line echoes nothing else."""
    return value if isinstance(value, str) and _CODE.fullmatch(value) else None


def safe_word(value: object) -> str | None:
    """What is wrong, only if it is a word of the API: letters and underscores, no digit."""
    return value if isinstance(value, str) and _WORD.fullmatch(value) else None


def safe_id(value: object) -> str | None:
    return value if isinstance(value, str) and _ID.fullmatch(value) else None


def phrase(code: str | None) -> str:
    """The code in words. A code that is not in the table is named, never explained."""
    if code is not None and code in _PHRASES:
        return _PHRASES[code]
    shown = safe_code(code)
    return (
        f"the source did not confirm it (`{shown}`)" if shown else "the source did not confirm it"
    )


def _reason_phrase(o: Outcome) -> str:
    if o.reason == "rejected":
        code = safe_code(o.code)
        status = o.status
        if isinstance(status, bool) or not isinstance(status, int) or not 100 <= status <= 599:
            return "Levyrail refused the check"
        if not code:
            return f"Levyrail refused the check ({status})"
        why = safe_word(o.detail)
        return f"Levyrail refused the check ({status} {code}{': ' + why if why else ''})"
    return _REASON_PHRASES.get(o.reason or "", "the outcome is not confirmed")


def _detail(o: Outcome) -> str:
    if o.state in ("READING",):
        return "the read has not ended"
    if o.state == "NOT_CHECKED":
        return _reason_phrase(o)
    return phrase(o.failed if o.state == "MISMATCH" and o.failed else o.code)


def clean_name(value: str) -> str:
    """A tool name or type as the developer wrote it: printable ASCII, no backtick, one line."""
    return "".join(c if 0x20 <= ord(c) <= 0x7E and c != "`" else "?" for c in str(value))[:128]


def _not_confirmed_tail(tool: str) -> str:
    return f"Do not call `{clean_name(tool)}` again for this. Report it as not confirmed."


def line(tool: str, type_: str, o: Outcome) -> str:
    """The line added to a mapped tool's result (ADR-033 §2.5). It never invites a repeat."""
    type_ = clean_name(type_)
    if o.state == "VERIFIED":
        return (
            f"[levyrail] VERIFIED {type_} (verification {safe_id(o.verification_id) or 'unknown'})."
        )
    if o.state == "MISMATCH":
        return f"[levyrail] MISMATCH {type_}: {_detail(o)}. {_FIX_MISMATCH}"
    head = o.state if o.state in VERDICTS else "NOT CONFIRMED"
    return f"[levyrail] {head} {type_}: {_detail(o)}. {_not_confirmed_tail(tool)}"


def gate_message(tool: str, o: Outcome) -> str:
    """The gate's sentence for one call that did not pass (ADR-033 §2.4)."""
    if o.state == "MISMATCH":
        check = safe_code(o.failed) or safe_code(o.code) or "unknown"
        name = clean_name(tool)
        return f"`{name}` wrote something that differs at the source (`{check}`). {_FIX_MISMATCH}"
    return f"`{clean_name(tool)}`: the outcome is not confirmed. {_not_confirmed_tail(tool)}"


def since_string(now_ms: float, margin_ms: float) -> str:
    """``since``: the time minus the margin, RFC 3339 UTC, three fraction digits (ADR-032 §3.2)."""
    ms = math.floor(now_ms - margin_ms)
    moment = datetime.fromtimestamp(ms // 1000, timezone.utc)
    return f"{moment:%Y-%m-%dT%H:%M:%S}.{ms % 1000:03d}Z"


def earlier_by_one_second(since: str) -> str:
    """The next attempt after ``same_second_as_token`` (ADR-033 §2.4): one more second back."""
    moment = datetime.strptime(since, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
    return f"{moment - timedelta(seconds=1):%Y-%m-%dT%H:%M:%S}.{moment.microsecond // 1000:03d}Z"


def idempotency_key(run_id: str, call_id: str, attempt: int, since: str) -> str:
    """``lr-va-`` and the sha256 of the JCS of ``[run_id, call_id, attempt, since]`` (ADR-033 §2.3).

    It hashes ``since`` as well, so a thread id that a framework reuses, or a process that starts
    again at attempt 1, never sends the same key with another body."""
    digest = hashlib.sha256(canonical_bytes([run_id, call_id, attempt, since])).hexdigest()
    return f"lr-va-{digest}"


def call_id_for(framework_id: object) -> str:
    """The framework's tool-call id when it is 1 to 255 visible ASCII characters (``!`` to ``~``),
    else a random UUID. It is sent as ``external.action_id``, which the contract bounds the same
    way: an id with a space would be refused (400) and the call never verified (finding T11)."""
    if (
        isinstance(framework_id, str)
        and 1 <= len(framework_id) <= 255
        and all(0x21 <= ord(c) <= 0x7E for c in framework_id)
    ):
        return framework_id
    return str(uuid.uuid4())


def trace_id_for(value: object) -> str | None:
    """The framework's trace id when it is a W3C trace id (32 lower-case hex, not all zero)."""
    ok = isinstance(value, str) and _TRACE.fullmatch(value) and value != "0" * 32
    return value if ok and isinstance(value, str) else None
