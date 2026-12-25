"""The client: every route goes to its path with its method, only the three creating routes carry
an Idempotency-Key (docs/api-spec-v1.md 1.6), and the types are those of the OpenAPI document
(packages/sdk-ts/test/client.test.ts)."""

from __future__ import annotations

import json
import re
from collections.abc import Callable
from pathlib import Path
from typing import Any, get_type_hints

import pytest

from conftest import ID, KEY, Fake, reply
from levyrail import Client, LevyrailError
from levyrail._client import Actions, Anomaly, Budget, KillSwitch, Policy, Usage

DOC = json.loads((Path(__file__).resolve().parents[3] / "apps/api/openapi.json").read_text("utf-8"))
X: Any = {}  # a body the fake does not read


def setup(fake: Fake, *replies: Any) -> Client:
    fake.script(*replies)
    fake.default = reply(200, {})
    n = iter(range(1, 100))
    return Client(api_key=KEY, base_url=fake.url, new_idempotency_key=lambda: f"key-{next(n)}")


def call_all(c: Client) -> None:
    a = c.actions
    a.propose(X)
    a.get(ID)
    a.list({"limit": 5, "type": "http.request"})
    a.receipt(ID)
    a.cancel(ID)
    a.cancel(ID, {"reason": "no longer needed"})
    a.decide(ID, {"decision": "approve", "snapshot_hash": "a" * 64})
    a.issue_execution_token(ID)
    a.report_result(ID, X)
    a.resolve_unknown(ID, X)
    c.budget.get({"currency": "USD"})
    c.policy.get()
    c.policy.publish(X)
    c.policy.put(X)
    c.kill_switch.get()
    c.kill_switch.set(X)
    c.usage.get()
    c.anomaly.alerts()
    c.anomaly.settings()
    c.anomaly.set_settings(X)
    a.undo(ID, {"summary": "wrong price"})
    c.verify(X)
    c.get_verification(ID)
    a.confirmations(ID)
    c.get_verification_confirmations(ID)


def test_every_operation_goes_to_its_method_and_path_and_a_key_only_on_a_create(
    fake: Fake,
) -> None:
    call_all(setup(fake))
    marks = [f"{s.method} {s.path}{' [key]' * ('Idempotency-Key' in s.headers)}" for s in fake.seen]
    assert marks == [
        "POST /v1/actions [key]",
        f"GET /v1/actions/{ID}",
        "GET /v1/actions?limit=5&type=http.request",
        f"GET /v1/actions/{ID}/receipt",
        f"POST /v1/actions/{ID}/cancel",
        f"POST /v1/actions/{ID}/cancel",
        f"POST /v1/approvals/{ID}/decision",
        f"POST /v1/actions/{ID}/execution-token [key]",
        f"POST /v1/actions/{ID}/result [key]",
        f"POST /v1/actions/{ID}/resolution",
        "GET /v1/budget?currency=USD",
        "GET /v1/policy",
        "POST /v1/policy/versions",
        "PUT /v1/policy",
        "GET /v1/kill-switch",
        "POST /v1/kill-switch",
        "GET /v1/usage",
        "GET /v1/anomaly/alerts",
        "GET /v1/anomaly/settings",
        "PUT /v1/anomaly/settings",
        f"POST /v1/actions/{ID}/undo [key]",
        "POST /v1/verifications [key]",
        f"GET /v1/verifications/{ID}",
        f"GET /v1/actions/{ID}/confirmations",
        f"GET /v1/verifications/{ID}/confirmations",
    ]
    # an optional body that is left out is not sent
    assert [fake.seen[i].body for i in (4, 5, 7)] == [b"", b'{"reason":"no longer needed"}', b""]


def test_a_new_key_for_each_create_and_the_callers_own_when_given(fake: Fake) -> None:
    c = setup(fake)
    c.actions.propose(X)
    c.actions.propose(X)
    c.actions.propose(X, idempotency_key="mine-1")
    c.actions.report_result(ID, X, idempotency_key='a "b"')
    c.actions.issue_execution_token(ID, idempotency_key="t-1")
    keys = [s.headers["Idempotency-Key"] for s in fake.seen]
    assert keys == ['"key-1"', '"key-2"', '"mine-1"', '"a \\"b\\""', '"t-1"']


def test_an_id_is_checked_before_anything_is_sent(fake: Fake) -> None:
    a = setup(fake).actions
    calls: list[Callable[[], object]] = [
        lambda: a.get("../x"),
        lambda: a.receipt("a/b"),
        lambda: a.cancel(""),
        lambda: a.decide("..", X),
        lambda: a.issue_execution_token("x?y"),
        lambda: a.report_result("%2e", X),
        lambda: a.resolve_unknown(" ", X),
    ]
    for call in calls:
        with pytest.raises(ValueError):
            call()
    assert fake.seen == []


def test_a_key_an_address_or_a_retry_count_that_is_not_safe_is_refused_at_creation() -> None:
    bads: list[dict[str, Any]] = [{"api_key": "has space"}, {"base_url": "http://api.example.com"}]
    for bad in bads:
        with pytest.raises(ValueError):
            Client(**({"api_key": KEY} | bad))
    options: list[dict[str, Any]] = [{"max_retries": 11}, {"max_retries": True}]
    for opts in [*options, {"max_wait_ms": float("nan")}]:
        with pytest.raises(ValueError):
            Client(api_key=KEY, **opts)
    assert KEY not in repr(Client(api_key=KEY)) + repr(Client(api_key=KEY).actions)


def page(ids: list[str], cursor: str | None) -> Any:
    return reply(200, {"data": [{"action_id": i} for i in ids], "next_cursor": cursor})


def test_list_all_follows_next_cursor_over_every_page(fake: Fake) -> None:
    c = setup(fake, page(["a", "b"], "c1"), page(["c"], "c2"), page([], None))
    got: list[Any] = list(c.actions.list_all({"limit": 2, "cursor": "ignored"}))
    assert got == [{"action_id": "a"}, {"action_id": "b"}, {"action_id": "c"}]
    paths = [
        "/v1/actions?limit=2",
        "/v1/actions?limit=2&cursor=c1",
        "/v1/actions?limit=2&cursor=c2",
    ]
    assert [s.path for s in fake.seen] == paths


@pytest.mark.parametrize("second", ["c1", ""])
def test_list_all_stops_at_a_repeated_or_empty_cursor_after_the_pages(
    fake: Fake, second: str
) -> None:
    c = setup(fake, page(["a"], "c1"), page(["b"], second), page(["x"], "c9"))
    got: list[object] = []
    with pytest.raises(LevyrailError) as e:
        for item in c.actions.list_all():
            got.append(item)
    assert (e.value.code, e.value.status, len(got), len(fake.seen)) == (
        "invalid_response",
        200,
        2,
        2,
    )


def norm(path: str) -> str:
    return re.sub(r"\{[a-z_]+\}", "{}", path.split("?")[0].replace(ID, "{}"))


#: The public projection (spec 0, 6): not internal, not for the dashboard; the public receipt is
#: not in the client yet (issue #666).
PUBLIC = {
    f"{method.upper()} {norm(path)}": op
    for path, item in DOC["paths"].items()
    for method, op in item.items()
    if op.get("x-levyrail-status") != "internal"
    and op.get("x-levyrail-audience") != "dashboard"
    and op["operationId"]
    not in (
        "getPublicReceipt",
        "getReceiptKeys",
        "getAnchorAddresses",
        "listPublicAnchors",
        "getPublicAnchor",
        "getPublicAnchorTimestampToken",
        "getPublicAnchorRoot",
        # a ZIP, no JSON type: tests/test_evidence_pack_download.py proves these three routes
        "getActionEvidencePack",
        "getVerificationEvidencePack",
        "getPublicEvidencePack",
        "getPublicVerification",
        "getOpenApi",
        "health",
    )
}


def test_the_routes_are_exactly_the_public_operations_of_the_document(fake: Fake) -> None:
    call_all(setup(fake))
    sent = {f"{s.method} {norm(s.path)}": "Idempotency-Key" in s.headers for s in fake.seen}
    assert sorted(sent) == sorted(PUBLIC)
    for route, op in PUBLIC.items():
        takes_key = any(p.get("name") == "Idempotency-Key" for p in op.get("parameters", []))
        assert sent[route] is takes_key, route


METHODS = {
    "proposeAction": Actions.propose,
    "getAction": Actions.get,
    "listActions": Actions.list,
    "getActionReceipt": Actions.receipt,
    "cancelAction": Actions.cancel,
    "decideApproval": Actions.decide,
    "issueExecutionToken": Actions.issue_execution_token,
    "reportActionResult": Actions.report_result,
    "resolveUnknownAction": Actions.resolve_unknown,
    "getBudget": Budget.get,
    "getPolicy": Policy.get,
    "publishPolicy": Policy.publish,
    "putPolicy": Policy.put,
    "getKillSwitch": KillSwitch.get,
    "setKillSwitch": KillSwitch.set,
    "getUsage": Usage.get,
    "listAnomalyAlerts": Anomaly.alerts,
    "getAnomalySettings": Anomaly.settings,
    "setAnomalySettings": Anomaly.set_settings,
    "undoAction": Actions.undo,
    "createVerification": Client.verify,
    "getVerification": Client.get_verification,
    "listActionConfirmations": Actions.confirmations,
    "listVerificationConfirmations": Client.get_verification_confirmations,
}


def first_public_ref(schema: dict[str, Any]) -> str:
    """The schema an operation names: the first branch of a union (the public one, first)."""
    ref: str = (schema.get("oneOf") or schema.get("anyOf") or [schema])[0]["$ref"]
    return ref.rsplit("/", 1)[-1]


def test_the_types_are_those_of_the_document() -> None:
    assert sorted(op["operationId"] for op in PUBLIC.values()) == sorted(METHODS)
    for op in PUBLIC.values():
        names = METHODS[op["operationId"]].__annotations__  # as written: "s.<Schema>"
        ok = next(v for k, v in op["responses"].items() if k.startswith("2"))
        assert names["return"] == "s." + first_public_ref(
            ok["content"]["application/json"]["schema"]
        )
        body = op.get("requestBody")
        if body is not None:
            want = "s." + first_public_ref(body["content"]["application/json"]["schema"])
            optional = body.get("required") is not True
            assert names["body"] == (f"{want} | None" if optional else want), op["operationId"]
        query = [p for p in op.get("parameters", []) if p["in"] == "query"]
        if query:
            want = "s." + op["operationId"][:1].upper() + op["operationId"][1:] + "Query"
            assert names["query"] == f"{want} | None"
    get_type_hints(Actions.list)  # every name resolves
