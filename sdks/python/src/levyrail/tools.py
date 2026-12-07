"""Function-calling tools for an agent: the three tools of the MCP server, for any model that calls
functions (docs/integrations/function-calling.md).

``propose_action``, ``check_budget`` and ``get_receipt`` are the same tools, with the same input
schemas and the same answers, as ``packages/mcp-server`` (docs/integrations/mcp-server.md).
``definitions()`` gives them as JSON Schema; ``anthropic_tools()``, ``openai_tools()`` and
``openai_responses_tools()`` wrap them in each API's shape; ``run_tool`` runs one call the model
made.

What is not here, on purpose: approving, the execution token, the result report, the kill switch,
policy and usage. An agent that can propose and read must not be able to approve itself. No tool
takes a tenant or a key: the scope is the key of the ``Client`` and nothing else.
"""

from __future__ import annotations

import copy
import json
import re
import uuid
from dataclasses import dataclass
from importlib import resources
from typing import Any, cast
from urllib.parse import quote

from levyrail._client import Client
from levyrail._transport import _dumps
from levyrail.errors import LevyrailError, LevyrailNetworkError

__all__ = [
    "ToolResult",
    "anthropic_tools",
    "definitions",
    "openai_responses_tools",
    "openai_tools",
    "run_tool",
]

#: ``tools.json`` is the one copy of the definitions; a test of ``packages/mcp-server`` fails when
#: the MCP server's tools differ from it.
_TOOLS: list[dict[str, Any]] = json.loads(
    resources.files("levyrail").joinpath("tools.json").read_text("utf-8")
)

_DECISION_NOTE = {
    "ALLOW": "ALLOW: policy allows this action. Nothing has been executed.",
    "REQUIRE_APPROVAL": (
        "REQUIRE_APPROVAL: a person must still decide. Do not act on it until it is approved."
    ),
    "DENY": "DENY: do not do this action.",
}
_NO_DECISION = (
    "The reply is not the expected shape: no decision known: treat as not allowed. "
    "Nothing has been executed."
)
_UNKNOWN_OUTCOME = (
    "The outcome is unknown: the action may have been created. Repeat the same call with the same "
    "idempotency_key (it is safe and returns the stored action). Do not make a new proposal with "
    "a new key."
)


def definitions() -> list[dict[str, Any]]:
    """The tools as ``{name, description, input_schema}`` (JSON Schema, draft 7), a fresh copy."""
    return copy.deepcopy(_TOOLS)


def anthropic_tools() -> list[dict[str, Any]]:
    """For the ``tools`` argument of the Anthropic Messages API (same shape as ``definitions``)."""
    return definitions()


def openai_tools() -> list[dict[str, Any]]:
    """For the ``tools`` argument of the OpenAI Chat Completions API."""
    return [
        {
            "type": "function",
            "function": {
                "name": t["name"],
                "description": t["description"],
                "parameters": t["input_schema"],
            },
        }
        for t in definitions()
    ]


def openai_responses_tools() -> list[dict[str, Any]]:
    """For the ``tools`` argument of the OpenAI Responses API (the flat form)."""
    return [
        {
            "type": "function",
            "name": t["name"],
            "description": t["description"],
            "parameters": t["input_schema"],
        }
        for t in definitions()
    ]


@dataclass(frozen=True)
class ToolResult:
    """What to hand back to the model as the tool's result.

    ``content`` is the API's reply as JSON text, untouched (amounts stay strings of micro-units),
    then, for a proposal, one line that says a proposal is not permission. A failure is JSON with
    ``code``, ``retryable``, ``outcome_unknown`` and ``idempotency_key``, and ``is_error`` is true:
    pass it as ``is_error`` (Anthropic) or as the tool message's content (OpenAI).
    """

    content: str
    is_error: bool


def _fail(code: str, errors: list[dict[str, str]] | None = None) -> ToolResult:
    body: dict[str, Any] = {
        "code": code,
        "status": None,
        "retryable": False,
        "outcome_unknown": False,
        "attempts": 0,
        "idempotency_key": None,
    }
    if errors:
        body["errors"] = errors
    return ToolResult(json.dumps(body), True)


def _check(schema: dict[str, Any], value: object, path: str, out: list[dict[str, str]]) -> None:
    """The small part of JSON Schema the tools use. Messages name fields, never the values."""
    kind = schema.get("type")
    if kind == "object":
        if not isinstance(value, dict):
            out.append({"path": path, "message": "must be an object"})
            return
        props: dict[str, Any] = schema.get("properties", {})
        if not all(isinstance(k, str) for k in value):
            out.append({"path": path, "message": "keys must be strings"})
            return
        for name in schema.get("required", []):
            if name not in value:
                out.append({"path": f"{path}.{name}", "message": "is required"})
        for name, item in value.items():
            if name in props:
                _check(props[name], item, f"{path}.{name}", out)
            elif schema.get("additionalProperties") is False:
                out.append({"path": f"{path}.{str(name)[:64]}", "message": "is not a field"})
    elif kind == "string":
        if not isinstance(value, str):
            out.append({"path": path, "message": "must be a string"})
        elif "enum" in schema and value not in schema["enum"]:
            out.append({"path": path, "message": "is not one of the allowed values"})
        elif "pattern" in schema and re.fullmatch(schema["pattern"], value) is None:
            out.append({"path": path, "message": "does not have the required form"})


def _redact(text: str, api_key: str) -> str:
    """The text with the key taken out, in every form an answer may write it."""
    pointer = api_key.replace("~", "~0").replace("/", "~1")
    encoded = quote(api_key, safe="-_.!~*'()")
    forms = {f for k in (api_key, pointer, encoded) for f in (k, json.dumps(k)[1:-1])}
    forms.discard("")
    for form in sorted(forms, key=len, reverse=True):
        text = text.replace(form, "[redacted]")
    return text


def _failure(e: Exception, key: str | None) -> dict[str, Any]:
    """The error of a failed call as the spec lists it: never the key, the body or the address."""
    if isinstance(e, LevyrailError):
        out: dict[str, Any] = {
            "code": e.code,
            "status": e.status,
            "retryable": e.retryable,
            "outcome_unknown": e.outcome_unknown,
            "attempts": e.attempts,
            "idempotency_key": e.idempotency_key or key,
        }
        if e.retry_after_seconds is not None:
            out["retry_after_seconds"] = e.retry_after_seconds
        if e.errors is not None:
            out["errors"] = [{"path": f.path, "message": f.message} for f in e.errors]
        return out
    if isinstance(e, LevyrailNetworkError):
        return {
            "code": "timeout" if e.timed_out else "network_error",
            "status": None,
            "retryable": True,
            "outcome_unknown": e.outcome_unknown,
            "attempts": e.attempts,
            "idempotency_key": e.idempotency_key or key,
        }
    # the SDK's refusal before it sends anything (a bad value in a call)
    if isinstance(e, (TypeError, ValueError)):
        return {
            "code": "invalid_request",
            "status": None,
            "retryable": False,
            "outcome_unknown": False,
            "attempts": 0,
            "idempotency_key": key,
        }
    # anything else may have come after the request left: a create may have been done (hard rule 5)
    return {
        "code": "unknown_error",
        "status": None,
        "retryable": False,
        "outcome_unknown": key is not None,
        "attempts": None,
        "idempotency_key": key,
    }


def _decision_note(reply: object) -> str:
    policy = reply.get("policy") if isinstance(reply, dict) else None
    decision = policy.get("decision") if isinstance(policy, dict) else None
    note = _DECISION_NOTE.get(decision) if isinstance(decision, str) else None
    return f"A proposal is not permission. {note or _NO_DECISION}"


def run_tool(
    client: Client,
    name: str,
    arguments: dict[str, Any] | str | None = None,
    *,
    api_key: str | None = None,
) -> ToolResult:
    """Run one tool call the model made.

    ``arguments`` is the object the model produced, or its JSON text (as OpenAI gives it); nothing
    is sent until it matches the tool's schema exactly (an extra field is refused). Pass ``api_key``
    to have the key taken out of every text handed back, in case an answer echoes it (the MCP
    server always does; here it is off until you pass the key, which the ``Client`` does not give
    out).

    A ``propose_action`` call is made with one ``Idempotency-Key`` the tool makes. When the outcome
    is unknown (a timeout), the failure carries that key; call the tool again with the **same
    arguments and ``idempotency_key`` set to it**, never with a new key (spec 1.8, hard rule 5).
    """
    result = _run(client, name, arguments)
    if api_key is None:
        return result
    return ToolResult(_redact(result.content, api_key), result.is_error)


def _run(client: Client, name: str, arguments: dict[str, Any] | str | None) -> ToolResult:
    tool = next((t for t in _TOOLS if t["name"] == name), None)
    if tool is None:
        return _fail("unknown_tool")
    args: object = arguments
    if arguments is None or arguments == "":
        args = {}
    elif isinstance(arguments, str):
        try:
            args = json.loads(arguments)
        except (ValueError, RecursionError):  # not JSON, or nested past what Python reads
            return _fail("invalid_arguments", [{"path": "$", "message": "is not JSON"}])
    errors: list[dict[str, str]] = []
    _check(tool["input_schema"], args, "$", errors)
    # the one rule `tools.json` cannot say, as the MCP server has it: an own `__proto__` key is no
    # payload field (a JavaScript object would drop it without a word)
    payload = args.get("payload") if isinstance(args, dict) else None
    if isinstance(payload, dict) and "__proto__" in payload:
        errors.append({"path": "$.payload.__proto__", "message": "is not a payload field"})
    if errors:
        return _fail("invalid_arguments", errors)
    args = cast("dict[str, Any]", args)  # the schema said it is an object

    key: str | None = None
    try:
        if name == "propose_action":
            rest = {k: v for k, v in args.items() if k != "idempotency_key"}
            # one key per call, made here so an unknown outcome can name it
            key = args.get("idempotency_key") or str(uuid.uuid4())
            reply: Any = client.actions.propose(rest, idempotency_key=key)  # type: ignore[arg-type]
        elif name == "check_budget":
            reply = client.budget.get({"currency": args["currency"]} if "currency" in args else {})
        else:
            reply = client.actions.receipt(args["action_id"])
    except Exception as e:
        failure = _failure(e, key)
        lines = [_dumps(failure)]
        if failure["outcome_unknown"] is True and key is not None:
            lines.append(_UNKNOWN_OUTCOME)
        return ToolResult("\n".join(lines), True)
    # received: whatever its shape, it is the answer, never a failure (the action may exist)
    lines = [_dumps(reply)]
    if name == "propose_action":
        lines.append(_decision_note(reply))
    return ToolResult("\n".join(lines), False)
