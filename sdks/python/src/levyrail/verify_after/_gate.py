"""The completion gate's result and error (docs/adr/ADR-033 §2.4).

The gate passes on stored reads only: every mapped call of the run is ``VERIFIED`` (or, under
``on_no_verdict="open"``, not checked because Levyrail gave no answer), and at least
``min_verified`` calls are ``VERIFIED`` (rule 6). Nothing here holds customer content.
"""

from __future__ import annotations

from dataclasses import dataclass

GATES = ("required", "report", "off")
ON_NO_VERDICT = ("closed", "open")
UNMAPPED = ("allow", "block")
#: ADR-033 §2.3: the reasons that ``on_no_verdict="open"`` lets through. Every other reason fails,
#: every ``429`` too (a spent quota, too many requests): an agent can cause one itself.
OPEN_REASONS = ("levyrail_unavailable",)
#: A call that may be verified once more per round (ADR-033 §2.4). A refusal, a failed tool or a
#: map that threw has nothing new to read, and a spent quota would only be spent again.
#: A request limit has a short window, so the next round may be answered.
RETRY_REASONS = ("levyrail_unavailable", "rate_limited")


@dataclass(frozen=True)
class CallState:
    """One mapped call at the gate: its tool, type, state and, if it has one, its verification."""

    tool: str
    type: str
    state: str
    verification_id: str | None = None
    reason: str | None = None


@dataclass(frozen=True)
class GateResult:
    """What the gate found. ``passed`` is the whole answer; the rest is for the model and the
    developer. With ``gate="off"`` nothing was evaluated: ``passed`` is true, ``verified`` is 0 and
    ``calls`` is empty, so show it as "not checked", never as a verified run."""

    passed: bool
    mode: str
    #: How many calls are ``VERIFIED``, and their verification ids (the agent can quote them).
    verified: int
    verification_ids: tuple[str, ...]
    calls: tuple[CallState, ...]
    #: One sentence per call that did not pass (ADR-033 §2.4), for the model.
    messages: tuple[str, ...]
    #: Tools whose call was not checked and let through by ``on_no_verdict="open"``.
    not_checked: tuple[str, ...] = ()
    #: ``required``, not passed, and a round is left: the run continues with ``messages``.
    must_continue: bool = False
    #: ``required``, not passed and no round is left: the run ends with ``LevyrailGateError``.
    exhausted: bool = False
    #: The round this result is (1 for the first evaluation).
    round: int = 1

    @property
    def message(self) -> str:
        """The gate's message to the model: one sentence per unpassed call."""
        return " ".join(self.messages)

    def raise_if_exhausted(self) -> None:
        if self.exhausted:
            raise LevyrailGateError(self)


class LevyrailGateError(Exception):
    """The run ended without a verified write (``required``). It lists each call and its state,
    never a content: the agent's "done" is not shown as a success."""

    def __init__(self, result: GateResult) -> None:
        listed = (
            "; ".join(f"{c.tool}: {c.reason or c.state}" for c in result.calls) or "no mapped call"
        )
        super().__init__(f"the gate did not pass ({result.verified} verified): {listed}")
        self.result = result
