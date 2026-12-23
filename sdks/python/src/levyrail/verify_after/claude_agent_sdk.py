"""The Claude Agent SDK adapter of ADR-033 §2.1: hooks around a ``Run``.

The SDK's hooks are plain async functions ``(input, tool_use_id, context) -> dict``, so this module
imports nothing from the SDK at module level and needs no extra to be tested. A hook can refuse a
tool (``PreToolUse``), add context for the model after it (``PostToolUse``) and block a stop
(``Stop``); it cannot raise into the run: ``finish()`` does, after the stream ends (§2.4).

A hook that raises counts as "no decision" in the SDK, which would let the tool run unguarded. So
``pre_tool_use`` never raises (a failure is a deny) and its matcher sets ``on_failure="block"``.
"""

from __future__ import annotations

import importlib
from typing import Any

from levyrail.verify_after._run import Call, Refusal, Run

SOURCE = "claude_agent_sdk"  # the ``external.source`` of ADR-033 §2.3
# Seconds the SDK gives a hook. The guard makes no network call; a verification can take the
# client's own retries, and the gate verifies one call after the other.
PRE_TIMEOUT = 10.0
POST_TIMEOUT = 120.0
STOP_TIMEOUT = 300.0


def _deny(reason: str) -> dict[str, Any]:
    return {
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason,
        }
    }


class ClaudeAgentHooks:
    """The hooks of one ``Run``. Build one per ``query``; pass ``hooks()`` to the options."""

    def __init__(self, run: Run) -> None:
        self.run = run
        run.adopt_source(SOURCE)
        self._open: dict[str, Call] = {}

    def __repr__(self) -> str:
        return f"ClaudeAgentHooks({self.run!r})"

    async def pre_tool_use(self, input_data: Any, tool_use_id: str | None, context: Any) -> Any:
        """Refuse an unmapped tool (``unmapped="block"``) or a repeat of an unverified write. A
        failure of the guard itself is a deny: this hook never lets a tool through by raising."""
        try:
            return self._guard(input_data, tool_use_id)
        except Exception:
            return _deny("[levyrail] The guard could not check this call: it was not run.")

    def _guard(self, input_data: Any, tool_use_id: str | None) -> Any:
        name, args = _tool_of(input_data)
        if _in_subagent(input_data):
            # A subagent is its own run (ADR-033 §2.3): its writes are guarded here but are not
            # recorded, so they never count towards the gate of this run.
            refusal = self.run.check_tool(name, args)
            return _deny(refusal.message) if refusal is not None else {}
        raw = tool_use_id or _id_of(input_data)
        step = self.run.start(name, args, call_id=raw or None)
        if isinstance(step, Refusal):
            return _deny(step.message)
        if step is not None:
            if raw:
                self._open[raw] = step
            else:  # no id to pair the result with: the write is never confirmed (fails closed)
                self.run.tool_failed(step)
        return {}

    async def post_tool_use(self, input_data: Any, tool_use_id: str | None, context: Any) -> Any:
        """Verify the write and give the model the line of ADR-033 §2.5."""
        call = self._open.pop(tool_use_id or _id_of(input_data), None)
        if call is None:
            return {}
        await self.run.aafter(call, _result_of(input_data))
        return {
            "hookSpecificOutput": {
                "hookEventName": "PostToolUse",
                "additionalContext": self.run.line(call),
            }
        }

    async def post_tool_use_failure(
        self, input_data: Any, tool_use_id: str | None, context: Any
    ) -> Any:
        """A tool that failed is never verified (nothing is sent)."""
        call = self._open.pop(tool_use_id or _id_of(input_data), None)
        if call is not None:
            self.run.tool_failed(call)
        return {}

    async def stop(self, input_data: Any, tool_use_id: str | None, context: Any) -> Any:
        """The gate at a stop. ``required`` with a round left blocks the stop with the gate's
        message; the model keeps working. Otherwise the stop goes through: ``finish()`` decides."""
        result = await self.run.agate()
        if result.must_continue:
            return {"decision": "block", "reason": result.message}
        return {}

    def finish(self) -> Any:
        """Call after the stream ends: ``LevyrailGateError`` if ``required`` did not pass."""
        return self.run.finish()

    def hooks(self) -> dict[str, list[Any]]:
        """The ``hooks=`` option of ``ClaudeAgentOptions`` (needs ``claude-agent-sdk``)."""
        # Imported by name, so a type checker without the extra installed does not fail on it.
        HookMatcher = importlib.import_module("claude_agent_sdk").HookMatcher

        return {
            "PreToolUse": [
                HookMatcher(hooks=[self.pre_tool_use], timeout=PRE_TIMEOUT, on_failure="block")
            ],
            "PostToolUse": [HookMatcher(hooks=[self.post_tool_use], timeout=POST_TIMEOUT)],
            "PostToolUseFailure": [
                HookMatcher(hooks=[self.post_tool_use_failure], timeout=POST_TIMEOUT)
            ],
            "Stop": [HookMatcher(hooks=[self.stop], timeout=STOP_TIMEOUT)],
        }


def claude_agent_hooks(run: Run) -> ClaudeAgentHooks:
    return ClaudeAgentHooks(run)


def _tool_of(input_data: Any) -> tuple[str, Any]:
    data = input_data if isinstance(input_data, dict) else {}
    name = data.get("tool_name")
    return (name if isinstance(name, str) else ""), data.get("tool_input", {})


def _in_subagent(input_data: Any) -> bool:
    return isinstance(input_data, dict) and bool(input_data.get("agent_id"))


def _id_of(input_data: Any) -> str:
    value = input_data.get("tool_use_id") if isinstance(input_data, dict) else None
    return value if isinstance(value, str) else ""


def _result_of(input_data: Any) -> Any:
    return input_data.get("tool_response") if isinstance(input_data, dict) else None
