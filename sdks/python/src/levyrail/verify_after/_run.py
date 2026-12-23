"""The run handle of the verify-after core (docs/adr/ADR-033 §2.2, §2.3).

A run owns the ledger of its calls, so two runs, two keys or two orgs never share state. Each mapped
call goes ``before`` (record ``since`` and the call id, no network), the tool runs once, then
``after`` (one ``POST /v1/verifications``). ``after`` never raises into the tool. The core calls
only the two verification routes, which are reads at the source (rule 5): it never runs a tool
again, and it never sends a second verification for the same attempt.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import threading
import time
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Protocol

from levyrail._canonical import canonical_bytes
from levyrail.errors import LevyrailError, LevyrailNetworkError
from levyrail.verify_after import _text as text
from levyrail.verify_after._text import Outcome


class Verifications(Protocol):
    """The two calls of ADR-032 that the core makes (``Client.verifications`` has them)."""

    def create(self, body: Mapping[str, Any], *, idempotency_key: str) -> Mapping[str, Any]: ...

    def get(self, verification_id: str) -> Mapping[str, Any]: ...


@dataclass(frozen=True)
class Tool:
    """One mapped write tool (ADR-033 §2.2). Nothing is guessed from a tool's name."""

    #: An ADR-032 verifiable type, e.g. ``notion.create_page``.
    type: str
    #: Builds ADR-032's ``expected`` from the tool's arguments and, where needed, its result.
    #: Pure: it calls nothing. Takes ``(args)`` or ``(args, result)``.
    expected: Callable[..., Mapping[str, Any]]
    #: The provider's id, for a type whose object id comes from the caller. ``(args, result)``.
    object_id: Callable[..., str | None] | None = None
    #: A connector account id from the run's context, never from the arguments. ``(context)``.
    account: Callable[[Any], str | None] | None = None
    #: Turn the repeat guard off for a tool whose repeat is harmless.
    allow_repeat: bool = False


@dataclass(frozen=True)
class Refusal:
    """A call the wrapper refuses before the tool runs: ``blocked`` (unmapped) or ``repeat``."""

    kind: str
    message: str


@dataclass
class Call:
    """One ledger entry: a mapped call, its attempt and its latest outcome."""

    tool: str
    args: Any = field(repr=False)
    call_id: str
    since: str
    attempt: int
    trace_id: str | None = None
    outcome: Outcome | None = None
    #: ``after`` or ``tool_failed`` has taken this call: a second one changes nothing.
    started: bool = field(default=False, repr=False)
    #: The ADR-032 body once ``after`` built it; a later attempt reuses it.
    body: dict[str, Any] | None = field(default=None, repr=False)
    #: Of a call whose tool ran: the key of ``args``, for the repeat guard.
    args_key: str = field(default="", repr=False)


class MapError(Exception):
    """``expected`` or ``object_id`` threw or returned nothing where it is needed."""


def _apply(fn: Callable[..., Any], *args: Any) -> Any:
    """Call ``fn`` with as many of ``args`` as it takes (a map may take ``(args)`` or both)."""
    try:
        params = inspect.signature(fn).parameters.values()
    except (TypeError, ValueError):
        return fn(*args)
    if any(p.kind is p.VAR_POSITIONAL for p in params):
        return fn(*args)
    n = sum(p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD) for p in params)
    return fn(*args[:n])


def _ms(value: object, high: float) -> bool:
    """A real number of milliseconds in ``[0, high]``: not a bool, not NaN."""
    return isinstance(value, (int, float)) and not isinstance(value, bool) and 0 <= value <= high


def args_key(args: Any) -> str:
    """The exact arguments as one string (the repeat guard compares exact arguments, §2.4).

    It never raises and never puts content in an exception: arguments that cannot be keyed (a
    raising ``__repr__``, a nesting too deep) all share one key, so the guard refuses a repeat of
    such a call, the safe side of rule 5. ``1`` and ``1.0`` are the same key, ``True`` and ``1``
    are not."""
    try:
        return canonical_bytes(args).decode("utf-8")
    except Exception:  # noqa: S110 - any failure falls to the next form
        pass
    try:
        return json.dumps(args, sort_keys=True, default=repr)
    except Exception:
        return "<unkeyable>"


def classify_error(exc: BaseException) -> Outcome:
    """Why there is no verdict (ADR-033 §2.3). Only the network and spent retries may fail open."""
    if isinstance(exc, (LevyrailNetworkError, ConnectionError, TimeoutError)):
        return Outcome("NOT_CHECKED", reason="levyrail_unavailable")
    if isinstance(exc, LevyrailError) and isinstance(exc.status, int):
        code = text.safe_code(exc.code)
        if exc.status in (401, 403):
            return Outcome("NOT_CHECKED", reason="unauthorized", status=exc.status, code=code)
        if exc.status == 429 and exc.code == "quota_exceeded":
            return Outcome("NOT_CHECKED", reason="quota_exceeded", status=429, code=code)
        if exc.status >= 500 or exc.status in (408, 429):
            return Outcome("NOT_CHECKED", reason="levyrail_unavailable")
        return Outcome("NOT_CHECKED", reason="rejected", status=exc.status, code=code)
    # a fault of the caller's own port: it never opens the gate
    return Outcome("NOT_CHECKED", reason="rejected", code="client_error")


def outcome_of(answer: object) -> Outcome:
    """The server's answer as an outcome: one of the five verdicts, or ``READING``."""
    bad = Outcome("NOT_CHECKED", reason="rejected", code="invalid_response")
    if not isinstance(answer, Mapping):
        return bad
    try:
        vid = text.safe_id(answer.get("verification_id"))
        verdict = answer.get("verdict")
        if vid is None:
            return bad
        if isinstance(verdict, str) and verdict in text.VERDICTS:
            code, failed = text.safe_code(answer.get("code")), text.safe_code(answer.get("failed"))
            return Outcome(verdict, vid, code=code, failed=failed)
        if verdict is None and answer.get("state") == "reading":
            return Outcome("READING", vid)
    except Exception:  # an answer that raises when read is not an answer
        return bad
    return bad


class Run:
    """The ledger of one run. Safe for parallel tool calls: each entry is its own call."""

    def __init__(
        self,
        *,
        port: Verifications,
        tools: Mapping[str, Tool],
        run_id: str,
        context: Any,
        source: str,
        unmapped: str,
        read_only: frozenset[str],
        since_margin_ms: float,
        wait_ms: float,
        now: Callable[[], float],
    ) -> None:
        self._port = port
        self._tools = tools
        self.run_id = run_id
        self.context = context
        self._source = source
        self._unmapped = unmapped
        self._read_only = read_only
        if not _ms(since_margin_ms, 86_400_000):
            raise ValueError("since_margin_ms must be a number of milliseconds from 0 to one day")
        if not _ms(wait_ms, 10_000):
            raise ValueError("wait_ms must be a number of milliseconds from 0 to 10000")
        self._margin = since_margin_ms
        self._wait = "async" if wait_ms <= 0 else "sync"
        self._now = now
        self._lock = threading.Lock()
        self.calls: list[Call] = []
        self._attempts: dict[str, int] = {}

    def __repr__(self) -> str:  # never a key, never content
        return f"Run(run_id={self.run_id!r}, calls={len(self.calls)})"

    def is_mapped(self, tool: str) -> bool:
        return tool in self._tools

    def _take_attempt(self, call_id: str) -> int:
        """The next unused attempt for this ``(run, call id)``: a replayed call id never reuses a
        key (ADR-033 §2.4). The caller holds the lock."""
        n = self._attempts.get(call_id, 0) + 1
        self._attempts[call_id] = n
        return n

    def check_tool(self, tool: str, args: Any) -> Refusal | None:
        """The guard alone: refuse an unmapped tool under ``unmapped="block"``, and a repeat of a
        call that is not ``VERIFIED``, one still running included (ADR-033 §2.4). An adapter uses
        ``start``, which also records the call under the same lock. The guard compares exact
        arguments: a model that changes one character gets past it, which each README states."""
        key = args_key(args)  # outside the lock: a user's __repr__ may be slow
        with self._lock:
            return self._refusal(tool, key)

    def _refusal(self, tool: str, key: str) -> Refusal | None:
        m = self._tools.get(tool) if isinstance(tool, str) else None
        if m is None:
            if self._unmapped == "block" and not (
                isinstance(tool, str) and tool in self._read_only
            ):
                name = text.clean_name(tool)
                return Refusal("blocked", f"[levyrail] `{name}` is not a verified tool: blocked.")
            return None
        if m.allow_repeat:
            return None
        repeat = any(
            c.tool == tool
            and c.args_key == key
            and (c.outcome is None or c.outcome.state != "VERIFIED")
            for c in self.calls
        )
        if repeat:
            name = text.clean_name(tool)
            return Refusal(
                "repeat",
                f"[levyrail] `{name}` was already called with these arguments; the outcome is "
                "not confirmed. Do not call it again. Report it as not confirmed.",
            )
        return None

    def start(
        self, tool: str, args: Any, *, call_id: object = None, trace_id: object = None
    ) -> Call | Refusal | None:
        """What an adapter calls before each tool: a ``Refusal`` (do not run the tool, give the
        model its message), a ``Call`` (run the tool, then ``after``), or ``None`` for an unmapped
        tool that is allowed to run unverified. The guard and the record are one step, so two
        parallel identical calls cannot both pass."""
        key, since = args_key(args), self._since()
        with self._lock:
            refusal = self._refusal(tool, key)
            if refusal is not None:
                return refusal
            return self._record(tool, args, key, since, call_id, trace_id)

    def before(
        self, tool: str, args: Any, *, call_id: object = None, trace_id: object = None
    ) -> Call | None:
        """Just before the tool runs: record ``since`` and the call id. No network call. Returns
        ``None`` for a tool that is not mapped. It does not run the guard (see ``start``)."""
        key, since = args_key(args), self._since()
        with self._lock:
            return self._record(tool, args, key, since, call_id, trace_id)

    def _since(self) -> str:
        return text.since_string(self._now(), self._margin)

    def _record(
        self, tool: str, args: Any, key: str, since: str, call_id: object, trace_id: object
    ) -> Call | None:
        """The caller holds the lock; the key and the time were made before it."""
        if not isinstance(tool, str) or tool not in self._tools:
            return None
        cid = text.call_id_for(call_id)
        call = Call(tool, args, cid, since, self._take_attempt(cid), text.trace_id_for(trace_id))
        call.args_key = key
        self.calls.append(call)
        return call

    def _take(self, call: Call) -> bool:
        """Mark the call taken by ``after`` or ``tool_failed``; False if one already did. A call
        is sent once: a second ``after`` (or one after ``tool_failed``) changes nothing."""
        with self._lock:
            if call.started:
                return False
            call.started = True
            return True

    def tool_failed(self, call: Call) -> Outcome:
        """The tool threw: there is no claim to check and no request is sent."""
        if not self._take(call):
            return call.outcome or Outcome("READING")
        return self._set(call, Outcome("NOT_CHECKED", reason="tool_failed"))

    def after(self, call: Call, result: Any) -> Outcome:
        """After the tool returned: one ``POST``. It never raises, whatever happens: the tool's own
        result goes back to the model with the line of ``line(call)`` added. A call is sent once
        (rule 5): a second ``after`` returns what the first set, or ``READING`` while it runs."""
        if not self._take(call):
            return call.outcome or Outcome("READING")
        try:
            call.body = self._body(call, result)
            return self._send(call)
        except MapError:
            return self._set(call, Outcome("NOT_CHECKED", reason="map_error"))
        except Exception as exc:  # nothing may reach the tool
            return self._set(call, classify_error(exc))

    async def aafter(self, call: Call, result: Any) -> Outcome:
        """``after`` for an async framework: the sync transport runs in a worker thread, so the
        event loop never blocks (ADR-033 §2.1)."""
        return await asyncio.to_thread(self.after, call, result)

    def line(self, call: Call) -> str:
        """The line of ADR-033 §2.5 for the call's latest outcome."""
        return text.line(call.tool, self._tools[call.tool].type, call.outcome or Outcome("READING"))

    def _set(self, call: Call, outcome: Outcome) -> Outcome:
        with self._lock:
            call.outcome = outcome
        return outcome

    def _body(self, call: Call, result: Any) -> dict[str, Any]:
        m = self._tools[call.tool]
        try:
            expected = _apply(m.expected, call.args, result)
            if not isinstance(expected, Mapping):
                raise MapError
            body: dict[str, Any] = {"type": m.type, "expected": dict(expected)}
            if m.object_id is not None:
                oid = _apply(m.object_id, call.args, result)
                if not isinstance(oid, str) or not oid:
                    raise MapError
                body["object"] = {"id": oid}
            if m.account is not None:
                account = _apply(m.account, self.context)
                if account is not None:
                    if not isinstance(account, str) or not account:
                        raise MapError
                    body["account"] = account
        except MapError:
            raise
        except Exception as exc:  # the developer's map threw
            raise MapError from exc
        external: dict[str, Any] = {"source": self._source, "action_id": call.call_id}
        if call.trace_id is not None:
            external["trace_id"] = call.trace_id
        body.update(since=call.since, tier="lite", wait=self._wait, external=external)
        return body

    def _send(self, call: Call) -> Outcome:
        assert call.body is not None  # noqa: S101
        key = text.idempotency_key(self.run_id, call.call_id, call.attempt, call.since)
        answer = self._port.create(call.body, idempotency_key=key)
        return self._set(call, outcome_of(answer))


def new_run_id(framework_id: object = None) -> str:
    """The framework's own run or thread id where it has one, else a random UUID."""
    return text.call_id_for(framework_id) if framework_id is not None else str(uuid.uuid4())


def wall_clock_ms() -> float:
    return time.time() * 1000
