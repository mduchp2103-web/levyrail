"""Function-calling tools for an agent: the tools of the MCP server, for any model that calls
functions (docs/integrations/function-calling.md). ``verify`` and ``get_verification`` are offered
only with ``verify=True`` (pass ``verify_available(client)``), as the MCP server offers them only
once the API serves verifications.

``propose_action``, ``check_budget``, ``get_receipt``, ``get_action``, ``list_actions``,
``report_result``, ``undo_action``, ``verify`` and ``get_verification`` are the same tools, with
the same input schemas and the same answers, as ``packages/mcp-server``
(docs/integrations/mcp-server.md).
``definitions()`` gives them as JSON Schema; ``anthropic_tools()``, ``openai_tools()`` and
``openai_responses_tools()`` wrap them in each API's shape; ``run_tool`` runs one call the model
made.

``report_result`` asks for the execution token and uses it inside one call: the model never
holds it.

What is not here, on purpose: approving, the kill switch, policy and usage. An agent that can
propose and read must not be able to approve itself. No tool takes a tenant, a key or a token: the
scope is the key of the ``Client`` and nothing else.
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
from levyrail.verify_after._text import phrase as _phrase

__all__ = [
    "ToolResult",
    "anthropic_tools",
    "definitions",
    "openai_responses_tools",
    "openai_tools",
    "run_tool",
    "verify_available",
]

#: ``tools.json`` is the one copy of the definitions; a test of ``packages/mcp-server`` fails when
#: the MCP server's tools differ from it.
_TOOLS: list[dict[str, Any]] = json.loads(
    resources.files("levyrail").joinpath("tools.json").read_text("utf-8")
)
#: ``verify`` and ``get_verification`` (ADR-032), offered only with ``verify=True``: the MCP server
#: offers them once ``GET /v1/usage`` carries ``verifications``, and ``verify_available`` asks the
#: same, so neither offers a tool whose route does not answer yet (rule 10).
_VERIFY_TOOLS: list[dict[str, Any]] = json.loads(
    resources.files("levyrail").joinpath("tools_verify.json").read_text("utf-8")
)
#: the sentence ``report_result`` gains when ``verify`` is offered, as on the MCP server
REPORT_NOT_VERIFY = " Levyrail checks a reported write itself; do not also call verify for it."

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


def definitions(*, verify: bool = False) -> list[dict[str, Any]]:
    """The tools as ``{name, description, input_schema}`` (JSON Schema, draft 7), a fresh copy.

    ``verify=True`` puts ``verify`` and ``get_verification`` before them; pass
    ``verify_available(client)``.
    """
    if not verify:
        return copy.deepcopy(_TOOLS)
    tools = copy.deepcopy(_VERIFY_TOOLS + _TOOLS)
    for t in tools:
        if t["name"] == "report_result":
            t["description"] += REPORT_NOT_VERIFY
    return tools


def verify_available(client: Client) -> bool:
    """Whether the API serves verifications: ``GET /v1/usage`` carries ``verifications``
    (ADR-032 3.8). Any failure reads as no, the safe side."""
    try:
        usage: object = client.usage.get()
    except Exception:
        return False
    return isinstance(usage, dict) and isinstance(usage.get("verifications"), dict)


def anthropic_tools(*, verify: bool = False) -> list[dict[str, Any]]:
    """For the ``tools`` argument of the Anthropic Messages API (same shape as ``definitions``)."""
    return definitions(verify=verify)


def openai_tools(*, verify: bool = False) -> list[dict[str, Any]]:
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
        for t in definitions(verify=verify)
    ]


def openai_responses_tools(*, verify: bool = False) -> list[dict[str, Any]]:
    """For the ``tools`` argument of the OpenAI Responses API (the flat form)."""
    return [
        {
            "type": "function",
            "name": t["name"],
            "description": t["description"],
            "parameters": t["input_schema"],
        }
        for t in definitions(verify=verify)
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


_REPORT_UNKNOWN_OUTCOME = (
    "Repeat the same call with the same input (it is safe: it returns what was stored). Do not "
    "change outcome or cost, and do not do the work again."
)
_MAX_REQUEST_MICROS = 9223372036854775807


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
    elif kind == "array":
        if not isinstance(value, list):
            out.append({"path": path, "message": "must be a list"})
        elif len(value) > schema.get("maxItems", len(value)):
            out.append({"path": path, "message": "has too many items"})
        else:
            for i, item in enumerate(value):
                _check(schema.get("items", {}), item, f"{path}[{i}]", out)
    elif kind == "string":
        if not isinstance(value, str):
            out.append({"path": path, "message": "must be a string"})
        elif "enum" in schema and value not in schema["enum"]:
            out.append({"path": path, "message": "is not one of the allowed values"})
        # ASCII, as JavaScript reads the same patterns: Python's \d would match any Unicode digit
        elif "pattern" in schema and re.fullmatch(schema["pattern"], value, re.ASCII) is None:
            out.append({"path": path, "message": "does not have the required form"})
    elif kind == "integer":
        # a bool is an int to Python and a float may hold a whole number: neither is a JSON integer
        if not isinstance(value, int) or isinstance(value, bool):
            out.append({"path": path, "message": "must be an integer"})
        elif not schema.get("minimum", value) <= value <= schema.get("maximum", value):
            out.append({"path": path, "message": "is out of range"})


def _redact(text: str, *secrets: str) -> str:
    """The text with every secret taken out (the key, and the execution token once it is known), in
    every form an answer may write it."""
    forms = {
        f
        for k in secrets
        for v in (k, k.replace("~", "~0").replace("/", "~1"), quote(k, safe="-_.!~*'()"))
        for f in (v, json.dumps(v)[1:-1])
    }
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
        # which field, as the API's code for it; a sentence stays out (it can carry an id)
        if _safe(_CODE, e.detail) is not None:
            out["detail"] = e.detail
        if e.errors is not None:
            out["errors"] = [{"path": f.path, "message": f.message} for f in e.errors]
        for name in ("scope", "limit", "held", "reason"):
            value = getattr(e, name)
            if value is not None:
                out[name] = value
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


def _decision_note(reply: object, undo: bool = False) -> str:
    """An undo is never allowed without a person (ADR-020 2.4): for one, ALLOW is no decision."""
    policy = reply.get("policy") if isinstance(reply, dict) else None
    decision = policy.get("decision") if isinstance(policy, dict) else None
    # A decision is read only from an answer that is a proposal (it has an ``action_id``) and does
    # not itself say the action is denied (R6PY-9).
    about_an_action = isinstance(reply, dict) and isinstance(reply.get("action_id"), str)
    denied = isinstance(reply, dict) and reply.get("authorization_status") == "DENIED"
    known = (
        isinstance(decision, str)
        and about_an_action
        and not (denied and decision != "DENY")
        and not (undo and decision == "ALLOW")
    )
    note = _DECISION_NOTE.get(decision) if known and isinstance(decision, str) else None
    return f"A proposal is not permission. {note or _NO_DECISION}"


_TYPE = re.compile(r"[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,63}")
_VID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
_CODE = re.compile(r"[a-z][a-z0-9_]{0,63}")
# a key the fixed line may name: no space, bracket or period, so no sentence; others: only the JSON
_KEY_IN_LINE = re.compile(r"[A-Za-z0-9_-]{1,36}")


def _safe(pattern: re.Pattern[str], value: object) -> str | None:
    return value if isinstance(value, str) and pattern.fullmatch(value) else None


def verification_line(
    reply: object, asked_type: str, asked_id: str | None = None, *, type_known: bool = True
) -> str:
    """The fixed line of agent-discovery 3.1, as the MCP server writes it: the type, the verdict,
    the id and a phrase from ADR-033 2.5's table, never content. Every line but VERIFIED says "not
    confirmed" and never invites the write again (rule 5). A reply about another verification (not
    ``asked_id``) or another type (not ``asked_type``, when ``type_known``) has no verdict here
    (R6PY-3)."""
    r = reply if isinstance(reply, dict) else {}
    if (
        (asked_id is not None and str(r.get("verification_id")).lower() != asked_id.lower())
        or (type_known and r.get("type", asked_type) != asked_type)
        or r.get("state") not in (None, "done", "reading")
    ):
        r = {}
    type_ = _safe(_TYPE, r.get("type")) or asked_type
    vid = _safe(_VID, r.get("verification_id"))
    verdict = r.get("verdict")
    if r.get("state") == "reading" and vid is not None:
        return (
            f"[levyrail] Still reading {type_} (verification {vid}). Not confirmed yet: call "
            f"get_verification {vid} later. Do not repeat the write."
        )
    if verdict == "VERIFIED" and vid is not None:
        return (
            f"[levyrail] VERIFIED {type_} (verification {vid}). The signed receipt follows: "
            f"get_verification {vid}."
        )
    code = _safe(_CODE, r.get("code"))
    failed = _safe(_CODE, r.get("failed"))
    if verdict == "MISMATCH":
        return (
            f"[levyrail] MISMATCH {type_}: {_phrase(failed or code)}. Not confirmed. Correct it "
            "with an update, or report it as not done."
        )
    if verdict in ("NOT_FOUND", "PENDING", "UNVERIFIABLE"):
        return (
            f"[levyrail] {verdict} {type_}: {_phrase(code)}. Not confirmed. Do not repeat the "
            "write; report it as not confirmed."
        )
    return (
        f"[levyrail] No verdict for {type_}. Not confirmed. Do not repeat the write; report it "
        "as not confirmed."
    )


def _verify_failure_line(e: Exception, key: str) -> str:
    if isinstance(e, LevyrailNetworkError) or (isinstance(e, LevyrailError) and e.outcome_unknown):
        named = f" (idempotency key {key})" if _safe(_KEY_IN_LINE, key) else ""
        return (
            f"[levyrail] Could not reach Levyrail{named}. Not confirmed. Retry "
            "verify with the same idempotency key; do not repeat the write."
        )
    if isinstance(e, LevyrailError):
        code = _safe(_CODE, e.code) or "error"
        if e.status == 403:
            return f"[levyrail] This key may not verify: {code}. Not confirmed."
        if e.status == 422:
            return f"[levyrail] Levyrail cannot verify this: {code}. Not confirmed."
        if e.status == 429:
            return "[levyrail] Verification limit reached. Not confirmed."
        return f"[levyrail] Levyrail cannot verify this: {e.status} {code}. Not confirmed."
    return "[levyrail] Levyrail cannot verify this: no answer. Not confirmed."


def _verify(client: Client, args: dict[str, Any]) -> ToolResult:
    # one key per call, made here so an unknown outcome can name it
    key: str = args.get("idempotency_key") or str(uuid.uuid4())
    # tier, wait and the source are the server's, never the model's (agent-discovery 3.1)
    body: dict[str, Any] = {
        "type": args["type"],
        "expected": args["expected"],
        "since": args["since"],
        "tier": "lite",
        "wait": "sync",
        "external": {"source": "mcp"},
    }
    if "object_id" in args:
        body["object"] = {"id": args["object_id"]}
    if "account" in args:
        body["account"] = args["account"]
    try:
        reply: Any = client.verify(body, idempotency_key=key)  # type: ignore[arg-type]
    except Exception as e:
        return ToolResult(_verify_failure_line(e, key) + "\n" + _dumps(_failure(e, key)), True)
    return ToolResult(verification_line(reply, args["type"]) + "\n" + _dumps(reply), False)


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

    A ``propose_action`` or ``undo_action`` call is made with one ``Idempotency-Key`` the tool
    makes. When the outcome is unknown (a timeout), the failure carries that key; call the tool
    again with the **same arguments and ``idempotency_key`` set to it**, never with a new key
    (spec 1.8, hard rule 5).
    """
    result = _run(client, name, arguments)
    if api_key is None:
        return result
    return ToolResult(_redact(result.content, api_key), result.is_error)


def _check_cost(cost: object, out: list[dict[str, str]]) -> None:
    """The rules of ``cost`` that a schema without a union cannot say, as the MCP server has them:
    items go with state ``reported`` and only with it; an amount is at most a signed 64-bit
    integer."""
    if not isinstance(cost, dict):
        return  # absent: recorded unknown
    items = cost.get("items")
    if (cost.get("state") == "reported") != (items is not None):
        out.append({"path": "$.cost", "message": "items go with state reported, and only with it"})
    for i, item in enumerate(items if isinstance(items, list) else []):
        amount = item.get("amount_micros") if isinstance(item, dict) else None
        if isinstance(amount, str) and amount.isdigit() and int(amount) > _MAX_REQUEST_MICROS:
            out.append(
                {
                    "path": f"$.cost.items[{i}].amount_micros",
                    "message": "is at most 9223372036854775807",
                }
            )


def _report(client: Client, args: dict[str, Any]) -> ToolResult:
    """``report_result``: ask for the execution token and use it in this one call, so the model
    never holds it. Both keys come from the action: the same call again is a replay."""
    action_id = str(args["action_id"]).lower()
    keys = {"token": f"mcp-token-{action_id}", "report": f"mcp-result-{action_id}"}
    step = "token"
    secrets: list[str] = []
    try:
        issued: Any = client.actions.issue_execution_token(action_id, idempotency_key=keys["token"])
        token = issued.get("execution_token") if isinstance(issued, dict) else None
        if not isinstance(token, str) or not token:
            raise ValueError("no token in the reply")
        secrets.append(token)
        step = "report"
        cost = args.get("cost")
        body: dict[str, Any] = {
            "execution_token": token,
            "outcome": args["outcome"],
            "cost": {"state": "reported", "items": cost["items"]}
            if isinstance(cost, dict) and cost.get("state") == "reported"
            else {"state": "unknown"},
        }
        if "external_action_id" in args:
            body["external_action_id"] = args["external_action_id"]
        reply: Any = client.actions.report_result(
            action_id,
            body,  # type: ignore[arg-type]
            idempotency_key=keys["report"],
        )
    except Exception as e:
        failure = _failure(e, keys[step])
        if isinstance(e, ValueError) and step == "token":
            # a reply without a token: the token may have been issued, so it is an unknown outcome
            failure = {**failure, "code": "unknown_error", "outcome_unknown": True}
        failure["step"] = step
        lines = [_dumps(failure)]
        if failure["outcome_unknown"] is True:
            lines.append(f"The outcome of the {step} step is unknown. {_REPORT_UNKNOWN_OUTCOME}")
        return ToolResult(_redact("\n".join(lines), *secrets), True)
    return ToolResult(_redact(_dumps(reply), *secrets), False)


def _run(client: Client, name: str, arguments: dict[str, Any] | str | None) -> ToolResult:
    tool = next((t for t in _TOOLS + _VERIFY_TOOLS if t["name"] == name), None)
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
    for field in ("payload", "expected"):
        payload = args.get(field) if isinstance(args, dict) else None
        if isinstance(payload, dict) and "__proto__" in payload:
            errors.append({"path": f"$.{field}.__proto__", "message": "is not a payload field"})
    if name == "report_result" and not errors:
        _check_cost(cast("dict[str, Any]", args).get("cost"), errors)
    if errors:
        return _fail("invalid_arguments", errors)
    args = cast("dict[str, Any]", args)  # the schema said it is an object
    if name == "report_result":
        return _report(client, args)
    if name == "verify":
        return _verify(client, args)
    if name == "get_verification":
        try:
            got: Any = client.get_verification(args["verification_id"])
        except Exception as e:
            return ToolResult(_dumps(_failure(e, None)), True)
        line = verification_line(got, "the write", args["verification_id"], type_known=False)
        return ToolResult(line + "\n" + _dumps(got), False)

    key: str | None = None
    try:
        if name == "propose_action":
            rest = {k: v for k, v in args.items() if k != "idempotency_key"}
            # one key per call, made here so an unknown outcome can name it
            key = args.get("idempotency_key") or str(uuid.uuid4())
            reply: Any = client.actions.propose(rest, idempotency_key=key)  # type: ignore[arg-type]
        elif name == "undo_action":
            # one key per call, made here so an unknown outcome can name it
            key = args.get("idempotency_key") or str(uuid.uuid4())
            undo_body: Any = {"summary": args["summary"]} if "summary" in args else {}
            reply = client.actions.undo(args["action_id"], undo_body, idempotency_key=key)
        elif name == "check_budget":
            reply = client.budget.get({"currency": args["currency"]} if "currency" in args else {})
        elif name == "get_action":
            reply = client.actions.get(args["action_id"])
        elif name == "list_actions":
            # the API's `authorization_status`: no tool field may name auth (tenant, key, token)
            query = {
                "authorization_status" if k == "approval_status" else k: v for k, v in args.items()
            }
            reply = client.actions.list(query)  # type: ignore[arg-type]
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
    if name in ("propose_action", "undo_action"):
        lines.append(_decision_note(reply, undo=name == "undo_action"))
    return ToolResult("\n".join(lines), False)
