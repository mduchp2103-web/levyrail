"""The run handle of the verify-after core (docs/adr/ADR-033 §2.2, §2.3).

A run owns the ledger of its calls, so two runs, two keys or two orgs never share state. Each mapped
call goes ``before`` (record ``since`` and the call id, no network), the tool runs once, then
``after`` (one ``POST /v1/verifications``). ``after`` never raises into the tool. The core calls
only the two verification routes, which are reads at the source (rule 5): it never runs a tool
again, and it never sends a second verification for the same attempt.
"""

from __future__ import annotations

import asyncio
import copy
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
from levyrail.verify_after._gate import (
    GATES,
    ON_NO_VERDICT,
    OPEN_REASONS,
    RETRY_REASONS,
    CallState,
    GateResult,
)
from levyrail.verify_after._text import Outcome

DEFAULT_SOURCE = "sdk_python"  # the ``external.source`` of a run that no adapter has claimed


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
    #: The outcomes of earlier attempts: they stay on the handle (ADR-033 §2.4, supersession).
    history: list[Outcome] = field(default_factory=list, repr=False)
    #: The ADR-032 body once ``after`` built it; a later attempt reuses it.
    body: dict[str, Any] | None = field(default=None, repr=False)
    #: Of a call whose tool ran: the key of ``args``, for the repeat guard.
    args_key: str = field(default="", repr=False)
    #: The framework's own id for the call, ``None`` when it gave none (``call_id`` is then ours).
    framework_id: str | None = field(default=None, repr=False)
    #: ``pause`` marked it: the framework stopped the tool to wait (an approval), nothing was sent.
    paused: bool = field(default=False, repr=False)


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


def _about(answer: Mapping[str, Any], expected_type: str | None, call_id: str | None) -> bool:
    """Whether the answer can be about this write. A field the answer carries must match what was
    asked: the type of the mapped tool and the call id sent as ``external.action_id`` (R6PY-2).
    A field it leaves out is not held against it."""
    if expected_type is not None and answer.get("type", expected_type) != expected_type:
        return False
    external = answer.get("external")
    if external is None:
        return True
    if not isinstance(external, Mapping):
        return False
    return call_id is None or external.get("action_id", call_id) == call_id


def outcome_of(
    answer: object, *, expected_type: str | None = None, call_id: str | None = None
) -> Outcome:
    """The server's answer as an outcome: one of the five verdicts, or ``READING``. With the type
    and call id that were asked, an answer about another write is not a verdict."""
    bad = Outcome("NOT_CHECKED", reason="rejected", code="invalid_response")
    if not isinstance(answer, Mapping):
        return bad
    try:
        vid = text.safe_id(answer.get("verification_id"))
        verdict = answer.get("verdict")
        if vid is None:
            return bad
        if isinstance(verdict, str) and verdict in text.VERDICTS:
            # a verdict only from a finished record
            if answer.get("state") not in (None, "done") or not _about(
                answer, expected_type, call_id
            ):
                return bad
            code, failed = text.safe_code(answer.get("code")), text.safe_code(answer.get("failed"))
            return Outcome(verdict, vid, code=code, failed=failed)
        if verdict is None and answer.get("state") == "reading":
            if not _about(answer, expected_type, call_id):
                return bad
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
        gate: str = "required",
        min_verified: int = 1,
        on_no_verdict: str = "closed",
        max_gate_rounds: int = 2,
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
        for name, value, high in (
            ("min_verified", min_verified, 1_000),
            ("max_gate_rounds", max_gate_rounds, 10),
        ):
            if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= high:
                raise ValueError(f"{name} must be a whole number from 0 to {high}")
        if gate not in GATES:
            raise ValueError(f"gate must be one of {', '.join(GATES)}")
        if on_no_verdict not in ON_NO_VERDICT:
            raise ValueError(f"on_no_verdict must be one of {', '.join(ON_NO_VERDICT)}")
        self._gate_mode = gate
        self._min_verified = min_verified
        self._open = on_no_verdict == "open"
        self._max_rounds = max_gate_rounds
        self._failed_rounds = 0
        self._evaluations = 0
        #: The latest gate result, for ``report`` (the developer shows it).
        self.gate_result: GateResult | None = None
        self._state = "open"  # "open" | "running" | "ended", for the outer loops of the wrappers
        self._lock = threading.Lock()
        self._pauses = 0
        self._gate_lock = threading.Lock()
        self.calls: list[Call] = []
        self._attempts: dict[str, int] = {}

    def __repr__(self) -> str:  # never a key, never content
        return f"Run(run_id={self.run_id!r}, calls={len(self.calls)})"

    @property
    def source(self) -> str:
        """The ``external.source`` that this run sends."""
        return self._source

    def adopt_source(self, source: str) -> None:
        """For an adapter (ADR-033 §2.3): send the adapter's own ``external.source`` instead of the
        default ``sdk_python``. A source chosen on the factory is kept, and so is any source once a
        call has been recorded, so one run never reports two."""
        if source not in text.SOURCES:  # a typo fails here, not as a 400 on the first call
            raise ValueError(f"source must be one of {', '.join(text.SOURCES)}")
        with self._lock:
            if self._source == DEFAULT_SOURCE and not self.calls:
                self._source = source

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
            self._drop_paused(tool, key, call_id)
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
            self._drop_paused(tool, key, call_id)
            return self._record(tool, args, key, since, call_id, trace_id)

    def _drop_paused(self, tool: str, key: str, call_id: object) -> None:
        """The caller holds the lock. A paused call is replaced by the same call (tool, the
        framework's id and arguments) when the framework runs the tool again after the pause."""
        fid = text.call_id_for(call_id) if call_id is not None else None
        self.calls[:] = [
            c
            for c in self.calls
            if not (c.paused and c.tool == tool and c.args_key == key and c.framework_id == fid)
        ]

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
        call.framework_id = cid if call_id is not None else None
        self.calls.append(call)
        return call

    def _take(self, call: Call) -> bool:
        """Mark the call taken by ``after`` or ``tool_failed``; False if one already did. A call
        is sent once: a second ``after`` (or one after ``tool_failed``) changes nothing."""
        with self._lock:
            if call.started:
                return False
            call.started = True
            call.paused = False  # it ran (or failed): it no longer waits, and nothing replaces it
            return True

    def pause(self, call: Call) -> None:
        """The framework stopped the tool to wait, for an approval (LangGraph's ``interrupt()``):
        the tool did not fail and nothing was sent. The call stays unresolved, so the gate does not
        pass while it waits, and the same call replaces it when the tool runs again. The tool must
        not have written anything before it paused: nothing here can tell, and the replacement
        runs the whole tool again."""
        with self._lock:
            if not call.started:
                call.paused = True
                self._pauses += 1

    def _waiting(self) -> bool:
        """Whether a call is paused: its tool was stopped to wait and has not run again."""
        with self._lock:
            return any(c.paused for c in self.calls)

    def _pause_count(self) -> int:
        """How many times a tool was stopped to wait, over the run: a turn that paused nothing
        leaves it as it was, whatever an earlier turn left waiting."""
        with self._lock:
            return self._pauses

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

    # --- the completion gate (ADR-033 §2.4) ---

    def gate(self, *, can_continue: bool = True) -> GateResult:
        """Run the gate. It first reads each ``READING`` call once. From the second round on, it
        verifies each non-verified call once more (``attempt + 1``, a new key): a corrected
        ``MISMATCH`` then passes. ``can_continue=False`` is for streamed output, where the model's
        text is out already: a failing ``required`` gate is then exhausted at once. Call it once
        per stop: each call that does not pass uses one round, with no model turn in between."""
        with self._gate_lock:
            if self._gate_mode == "off":
                self.gate_result = GateResult(True, "off", 0, (), (), ())
                return self.gate_result
            self._read_reading()
            if self._failed_rounds >= 1:
                self._reattempt()
            result = self._evaluate(can_continue)
            self.gate_result = result
            return result

    async def agate(self, *, can_continue: bool = True) -> GateResult:
        return await asyncio.to_thread(self.gate, can_continue=can_continue)

    def finish(self) -> GateResult:
        """The end of a streamed run: one evaluation, and ``LevyrailGateError`` if ``required``
        did not pass. With ``report`` the result is only returned. The run has ended after it: a
        further ``run_with_gate`` on it raises, as it would pass again on the same write."""
        with self._lock:
            self._state = "ended"
        result = self.gate(can_continue=False)
        result.raise_if_exhausted()
        return result

    def _claim(self) -> None:
        """The start of an outer loop (``run_with_gate``): one at a time, and none on a run that has
        ended, because its gate would pass on the write of the turn before."""
        with self._lock:
            if self._state == "ended":
                raise RuntimeError("this run has ended: make a new run for the next one")
            if self._state == "running":
                raise RuntimeError("this run is already running")
            self._state = "running"

    def _release(self, *, ended: bool) -> None:
        """The end of an outer loop: ended when a gate result (or its error) closed it; open again
        when it was paused for an approval or the framework's own error stopped it."""
        with self._lock:
            if self._state == "running":  # a finish() inside the loop has ended it already
                self._state = "ended" if ended else "open"

    def _end(self) -> None:
        with self._lock:
            self._state = "ended"

    def _read_reading(self) -> None:
        for call in list(self.calls):
            o = call.outcome
            if o is None or o.state != "READING" or o.verification_id is None:
                continue
            answer: Outcome | None
            try:
                answer = outcome_of(
                    self._port.get(o.verification_id),
                    expected_type=self._tools[call.tool].type,
                    call_id=call.call_id,
                )
            except Exception:  # still reading: the next round reads again
                answer = None
            if (
                answer is not None
                and answer.state in text.VERDICTS
                and answer.verification_id == o.verification_id
            ):
                self._set(call, answer)

    def _reattempt(self) -> None:
        for call in list(self.calls):
            o = call.outcome
            if o is None or call.body is None or not self._retryable(o):
                continue
            last = call.history[-1] if call.history else None
            failed_try = last is not None and last.state == "NOT_CHECKED"
            if failed_try and last is not None and last.reason not in RETRY_REASONS:
                continue  # the last extra attempt was refused for good: do not send it again
            with self._lock:
                if not any(h is o for h in call.history):
                    call.history.append(o)
                call.attempt = self._take_attempt(call.call_id)
                if o.code == "same_second_as_token" and not failed_try:
                    call.since = text.earlier_by_one_second(call.since)
                    call.body["since"] = call.since
            try:
                self._send(call)
            except Exception as exc:  # never into the run
                self._set(call, classify_error(exc))
            latest = call.outcome
            if latest is not None and latest.state == "NOT_CHECKED" and o.state in text.VERDICTS:
                # The extra attempt got no answer, so it supersedes nothing: the stored verdict
                # stays the deciding one (rule 6); the failed attempt stays in the history.
                with self._lock:
                    call.history.append(latest)
                self._set(call, o)

    @staticmethod
    def _retryable(o: Outcome) -> bool:
        if o.state == "NOT_CHECKED":
            return o.reason in RETRY_REASONS
        return o.state in text.VERDICTS and o.state != "VERIFIED"

    def _evaluate(self, can_continue: bool) -> GateResult:
        self._evaluations += 1
        states: list[CallState] = []
        messages: list[str] = []
        ids: list[str] = []
        not_checked: list[str] = []
        failing = False
        counted: set[tuple[str, str, str]] = set()
        for call in list(self.calls):
            o = call.outcome or Outcome("READING")
            m = self._tools[call.tool]
            states.append(CallState(call.tool, m.type, o.state, o.verification_id, o.reason))
            if o.state == "VERIFIED":
                # One piece of evidence counts once: the same write replayed (same call id, tool
                # and arguments) or one verification shared by two entries is not two writes.
                same_write = (call.call_id, call.tool, call.args_key)
                vid = o.verification_id or ""
                if same_write in counted:
                    continue
                if vid and vid in ids:
                    # Another write was given the same verification: one answer cannot confirm two
                    # writes (R6PY-2), so this one is not confirmed.
                    failing = True
                    messages.append(
                        text.gate_message(
                            call.tool,
                            Outcome("NOT_CHECKED", vid, reason="rejected", code="invalid_response"),
                        )
                    )
                    continue
                counted.add(same_write)
                ids.append(vid)
            elif o.state == "NOT_CHECKED" and self._open and o.reason in OPEN_REASONS:
                not_checked.append(call.tool)
            else:
                failing = True
                messages.append(text.gate_message(call.tool, o))
        short = len(ids) < self._min_verified
        if short and not failing:
            messages.append(
                f"[levyrail] The run needs {self._min_verified} verified write(s) and has "
                f"{len(ids)}. Report what is not confirmed; do not say it is done."
            )
        passed = not failing and not short
        required = self._gate_mode == "required" and not passed
        cont = required and can_continue and self._failed_rounds < self._max_rounds
        if cont:
            self._failed_rounds += 1
        return GateResult(
            passed=passed,
            mode=self._gate_mode,
            verified=len(ids),
            verification_ids=tuple(ids),
            calls=tuple(states),
            messages=tuple(messages),
            not_checked=tuple(not_checked),
            must_continue=cont,
            exhausted=required and not cont,
            round=self._evaluations,
        )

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
            body: dict[str, Any] = {"type": m.type, "expected": copy.deepcopy(dict(expected))}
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
        return self._set(
            call,
            outcome_of(answer, expected_type=self._tools[call.tool].type, call_id=call.call_id),
        )


def new_run_id(framework_id: object = None) -> str:
    """The framework's own run or thread id where it is 1 to 255 printable ASCII (a space
    included), else a random UUID. It is only hashed into the idempotency key and never sent, so
    the contract's narrower ``AsciiId`` (no space, finding T11) does not bound it."""
    if (
        isinstance(framework_id, str)
        and 1 <= len(framework_id) <= 255
        and all(0x20 <= ord(c) <= 0x7E for c in framework_id)
    ):
        return framework_id
    return str(uuid.uuid4())


def wall_clock_ms() -> float:
    return time.time() * 1000
