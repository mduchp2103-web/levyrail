"""LangChain tools for an agent that asks Levyrail before it acts (LEV-017).

Three tools, the same as the MCP server (docs/integrations/mcp-server.md): ``propose_action``,
``check_budget`` and ``get_receipt``. An agent proposes what it is about to do, a policy and a
person decide, and the agent acts only on the answer. **No tool here approves, cancels or
executes**: a person approves, with their own key, in the dashboard.

    from levyrail_tools import levyrail_tools

    tools = levyrail_tools()  # LEVYRAIL_API_KEY (and LEVYRAIL_BASE_URL) from the environment
    agent = create_agent(model, tools)  # whichever LangChain agent constructor you use

Every tool answers one JSON string: the API's answer, or ``{"error": {...}}`` with the problem's
``code`` (docs/api-spec-v1.md section 1.7), so the model can read what went wrong and branch on it
instead of the run raising. The key is never part of an answer. The tenant comes from the key and
only from the key: no tool has a field for an organisation, a client or an agent, and a field a tool
does not have is refused rather than dropped.

Not tested inside a LangChain agent: the tests call the tools directly, against a local stand-in of
the API and against the mock of the repository. Check it in your own project.

Needs ``langchain-core`` and the ``levyrail`` package (``sdks/python``).
"""

from __future__ import annotations

import json
import os
import unicodedata
from typing import Annotated, Any, cast

from langchain_core.tools import BaseTool, StructuredTool
from levyrail import Client, LevyrailError, LevyrailNetworkError
from levyrail.schemas import GetBudgetQuery, ProposeGenericActionRequest
from pydantic import BaseModel, ConfigDict, Field, ValidationError

Micros = Annotated[str, Field(pattern=r"^(0|[1-9][0-9]*)$")]
Currency = Annotated[str, Field(pattern=r"^[A-Z]{3}$")]


class _Strict(BaseModel):
    """A field the tool does not have is an error the model can read, never dropped silently."""

    model_config = ConfigDict(extra="forbid")


class Estimate(_Strict):
    amount_micros: Micros = Field(
        description=(
            'What it may cost, in millionths of the currency, as a string: "250000" is 0.25.'
        )
    )
    currency: Currency = Field(description="Three capital letters, e.g. USD.")


class ProposeInput(_Strict):
    type: str = Field(description="The kind of action, `<domain>.<verb>`, e.g. `http.request`.")
    payload: dict[str, Any] = Field(
        description="Exactly what you are about to do: the request, the post, the transfer."
    )
    estimate: Estimate = Field(description="The most this action may cost. Never a number.")
    expires_at: str = Field(description="RFC 3339 time after which the proposal lapses.")
    idempotency_key: str | None = Field(
        default=None,
        pattern=r"^[\x20-\x7E]{1,255}$",
        description=(
            "Send the same key to propose the same thing once, even if you repeat the call. If an "
            "answer says outcome_unknown, repeat the call with exactly the same arguments and the "
            "idempotency_key it gave: never a new key."
        ),
    )


class BudgetInput(_Strict):
    currency: Currency | None = Field(default=None, description="Three capital letters.")


class ReceiptInput(_Strict):
    action_id: str = Field(
        pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
        description="The `action_id` that `propose_action` returned.",
    )


def _failure(error: Exception) -> dict[str, Any]:
    """What a model may read of a failure: the problem's code and advice, never a message or the API
    key. When the outcome is unknown the call may have been done: the answer then carries the
    `idempotency_key` of the call, which the model sends again with the same arguments to get what
    the server already made (it is the model's own key for this call, not a secret)."""
    if isinstance(error, LevyrailError):
        detail: dict[str, Any] = {
            "code": error.code,
            "status": error.status,
            "retryable": error.retryable,
        }
        for name in ("title", "detail", "remediation", "retry_after_seconds"):
            value = getattr(error, name)
            if value is not None:
                detail[name] = value
        if error.errors is not None:
            detail["errors"] = [{"path": e.path, "message": e.message} for e in error.errors]
        if error.outcome_unknown:
            detail["outcome_unknown"] = True
            if error.idempotency_key is not None:
                detail["idempotency_key"] = error.idempotency_key
        return {"error": detail}
    if isinstance(error, LevyrailNetworkError):
        return {
            "error": {
                "code": "network_error",
                "outcome_unknown": error.outcome_unknown,
                "timed_out": error.timed_out,
                # only a call that changes state has a key, and one that got no answer is unknown
                **(
                    {"idempotency_key": error.idempotency_key}
                    if error.idempotency_key is not None
                    else {}
                ),
            }
        }
    return {"error": {"code": "internal_error"}}


def _invalid(error: ValidationError) -> str:
    """What the model gets back when its input was refused before any call: the field and why, in
    the shape of the API's `validation_failed` (the value it sent is not repeated)."""
    return json.dumps(
        {
            "error": {
                "code": "validation_failed",
                "retryable": False,
                "errors": [
                    {
                        "path": "/" + "/".join(str(p) for p in e["loc"]),
                        "message": e["msg"],
                    }
                    for e in error.errors()
                ],
            }
        }
    )


MAX_UNKNOWN = 64


def _whole(v: Any) -> Any:
    """1.0 is 1, as in the JSON the API compares."""
    if isinstance(v, dict):
        return {k: _whole(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_whole(x) for x in v]
    return int(v) if isinstance(v, float) and v.is_integer() else v


def _same(body: ProposeGenericActionRequest) -> str:
    """What the API compares for a replay (spec 4.1): everything but `expires_at`, text in NFC."""
    compared = _whole({k: v for k, v in body.items() if k != "expires_at"})
    return unicodedata.normalize("NFC", json.dumps(compared, sort_keys=True, ensure_ascii=False))


def _settles(error: Any) -> bool:
    """Whether an answer settles an unknown proposal. The API looks for an action under the key
    before any final 409 or 422, so it found none, or another one. `validation_failed` is about the
    body, and the one sent before was the same. A limit, a refused key or another 400 says nothing.
    """
    if error is None:
        return True
    if error.get("status") == 400:
        return bool(error.get("code") == "validation_failed")
    return error.get("status") in (409, 422) and error.get("retryable") is False


#: A key of an unknown proposal with other content: what the API would say (spec 4.1), said here,
#: because the unknown one may never have reached it. Nothing is sent, and the unknown one stays.
_OTHER_CONTENT = {
    "error": {
        "code": "idempotency_key_mismatch",
        "status": 409,
        "retryable": False,
        "detail": (
            "This idempotency_key belongs to an earlier proposal with other content, whose outcome "
            "is still unknown. Nothing was sent, and nothing was decided about this proposal."
        ),
    }
}


def _answer(call: Any) -> str:
    try:
        return json.dumps(call())
    except Exception as error:
        return json.dumps(_failure(error))


def levyrail_tools(client: Client | None = None) -> list[BaseTool]:
    """The three tools, acting as whoever owns the client's key (default: the environment's)."""
    if client is None:
        base_url = os.environ.get("LEVYRAIL_BASE_URL")
        key = os.environ["LEVYRAIL_API_KEY"]
        client = Client(api_key=key) if base_url is None else Client(api_key=key, base_url=base_url)
    api = client
    #: The proposals whose outcome is unknown, by the key handed to the model: the body that was
    #: sent. A repeat sends this body again under this key, also when the model recomputed
    #: `expires_at`, so it is never a second proposal and never a 409. Other content is refused.
    unknown: dict[str, ProposeGenericActionRequest] = {}

    def propose_action(**fields: Any) -> str:
        proposal = ProposeInput(**fields)
        body = cast("ProposeGenericActionRequest", proposal.model_dump(exclude={"idempotency_key"}))
        key = proposal.idempotency_key
        if key is None:  # the same proposal again, the key forgotten: the unknown one's key
            key = next((k for k, b in unknown.items() if _same(b) == _same(body)), None)
        if key is not None and key in unknown:
            if _same(unknown[key]) != _same(body):  # never the earlier decision for this content
                return json.dumps(_OTHER_CONTENT)
            body = unknown[key]
        answer = _answer(lambda: api.actions.propose(body, idempotency_key=key))
        error = json.loads(answer).get("error")
        if error is not None and error.get("outcome_unknown") and "idempotency_key" in error:
            unknown[error["idempotency_key"]] = body
            while len(unknown) > MAX_UNKNOWN:
                del unknown[next(iter(unknown))]
        elif key is not None and _settles(error):
            unknown.pop(key, None)
        return answer

    def check_budget(currency: str | None = None) -> str:
        query: GetBudgetQuery = {} if currency is None else {"currency": currency}
        return _answer(lambda: api.budget.get(query))

    def get_receipt(action_id: str) -> str:
        return _answer(lambda: api.actions.receipt(action_id))

    return [
        StructuredTool.from_function(
            func=propose_action,
            name="propose_action",
            description=(
                "Ask Levyrail whether an action may run, before you do it. Nothing is executed: "
                "the answer is the policy decision (ALLOW, REQUIRE_APPROVAL or DENY) and an "
                "action id. Act only on ALLOW, or once a person has approved a REQUIRE_APPROVAL; "
                "on DENY do not act. A person approves, never you: no tool here can approve, "
                "cancel or decide. If the answer is an error with outcome_unknown, the proposal "
                "may exist: repeat the call with the same arguments and the idempotency_key it "
                "gave, never a new key. On idempotency_key_mismatch do not propose again: "
                "ask a person."
            ),
            args_schema=ProposeInput,
            handle_validation_error=_invalid,
        ),
        StructuredTool.from_function(
            func=check_budget,
            name="check_budget",
            description=(
                "Read the budget you are acting under: limit, spent, held and available, each in "
                "millionths of the currency as a string, and whether it is blocked. An amount that "
                "is not known yet is pending, never 0."
            ),
            args_schema=BudgetInput,
            handle_validation_error=_invalid,
        ),
        StructuredTool.from_function(
            func=get_receipt,
            name="get_receipt",
            description=(
                "Read the receipt of an action: the policy decision, who approved it, what ran, "
                "whether an independent check confirmed it (`verified`) or only you said so "
                "(`self_reported`), and what it cost. Use it to settle an outcome you are not "
                "sure of; do not repeat the action."
            ),
            args_schema=ReceiptInput,
            handle_validation_error=_invalid,
        ),
    ]
