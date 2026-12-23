"""The Claude Agent SDK adapter of ADR-033 §2.1: hooks around a ``Run``.

The SDK's hooks are plain async functions ``(input, tool_use_id, context) -> dict``, so this module
imports nothing from the SDK at module level and needs no extra to be tested. A hook can refuse a
tool (``PreToolUse``), add context for the model after it (``PostToolUse``) and block a stop
(``Stop``); it cannot raise into the run: ``finish()`` does, after the stream ends (§2.4).
"""

from __future__ import annotations

import importlib
from typing import Any

from levyrail.verify_after._run import Call, Refusal, Run


class ClaudeAgentHooks:
    """The hooks of one ``Run``. Build one per ``query``; pass ``hooks()`` to the options."""

    def __init__(self, run: Run) -> None:
        self.run = run
        self._open: dict[str, Call] = {}

    def __repr__(self) -> str:
        return f"ClaudeAgentHooks({self.run!r})"

    async def pre_tool_use(self, input_data: Any, tool_use_id: str | None, context: Any) -> Any:
        """Refuse an unmapped tool (``unmapped="block"``) or a repeat of an unverified write."""
        name, args = _tool_of(input_data)
        raw = tool_use_id or _id_of(input_data)
        step = self.run.start(name, args, call_id=raw or None)
        if isinstance(step, Refusal):
            return {
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "deny",
                    "permissionDecisionReason": step.message,
                }
            }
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
            "PreToolUse": [HookMatcher(hooks=[self.pre_tool_use])],
            "PostToolUse": [HookMatcher(hooks=[self.post_tool_use])],
            "PostToolUseFailure": [HookMatcher(hooks=[self.post_tool_use_failure])],
            "Stop": [HookMatcher(hooks=[self.stop])],
        }


def claude_agent_hooks(run: Run) -> ClaudeAgentHooks:
    return ClaudeAgentHooks(run)


def _tool_of(input_data: Any) -> tuple[str, Any]:
    data = input_data if isinstance(input_data, dict) else {}
    name = data.get("tool_name")
    return (name if isinstance(name, str) else ""), data.get("tool_input", {})


def _id_of(input_data: Any) -> str:
    value = input_data.get("tool_use_id") if isinstance(input_data, dict) else None
    return value if isinstance(value, str) else ""


def _result_of(input_data: Any) -> Any:
    return input_data.get("tool_response") if isinstance(input_data, dict) else None
