"""The public v1 API as typed calls (docs/api-spec-v1.md), as packages/sdk-ts/src/client.ts.

Each method is one row of the route table: the method and path, and whether the route takes an
``Idempotency-Key`` (section 1.6: only a create does, so only a create is ever sent again, 1.8). The
types are generated from the OpenAPI document (``levyrail.schemas``); ``tests/test_client.py``
walks openapi.json for the paths and methods. The public projection is here, except what the
dashboard uses (spec section 6) and ``GET /public/receipts/{public_id}``, which takes no
credential and so no client: ``get_public_receipt`` and ``get_public_evidence_pack`` (_public.py).
"""

from __future__ import annotations

from collections.abc import Callable, Iterator
from typing import Any, cast

from levyrail import schemas as s
from levyrail._send import Sender
from levyrail._transport import DEFAULT_BASE_URL, Call, check_id
from levyrail.errors import LevyrailError


class _Routes:
    def __init__(self, sender: Sender) -> None:
        self._send = sender.send

    def _get(self, path: str, query: object = None, id: str | None = None) -> Any:
        return self._send(Call("GET", path, query=cast("dict[str, object] | None", query), id=id))

    def _pack(self, path: str, id: str) -> bytes:
        call = Call("GET", path, id=check_id(id), file="application/zip")
        return cast("bytes", self._send(call))

    def _post(
        self,
        path: str,
        body: object = None,
        id: str | None = None,
        creates: bool = False,
        idempotency_key: str | None = None,
    ) -> Any:
        call = Call(
            "POST", path, body=body, id=id, creates=creates, idempotency_key=idempotency_key
        )
        return self._send(call)

    def _put(self, path: str, body: object) -> Any:
        """A state is replaced: no ``Idempotency-Key``, so no automatic resend (spec 4.6a)."""
        return self._send(Call("PUT", path, body=body))


class Actions(_Routes):
    def propose(
        self, body: s.ProposeGenericActionRequest, *, idempotency_key: str | None = None
    ) -> s.ProposeGenericActionResponse:
        """Propose an action (spec 4.1). The SDK makes the ``Idempotency-Key``; give your own to
        resend by hand (the one an error hands back)."""
        return cast(
            "s.ProposeGenericActionResponse",
            self._post("/v1/actions", body, None, True, idempotency_key),
        )

    def get(self, action_id: str) -> s.ActionStatusV1:
        return cast("s.ActionStatusV1", self._get("/v1/actions/{id}", None, action_id))

    def list(self, query: s.ListActionsQuery | None = None) -> s.ListActionsResponse:
        return cast("s.ListActionsResponse", self._get("/v1/actions", query))

    def list_all(
        self, query: s.ListActionsQuery | None = None, *, max_pages: int = 1000
    ) -> Iterator[s.ActionStatusV1]:
        """Every page of ``list``, following ``next_cursor``; raises ``invalid_response`` at a
        cursor the server repeats or leaves empty, or at a page that is not a page, after handing
        over what the earlier pages held.

        It reads at most ``max_pages`` pages. When the list goes on after the last of them it
        raises ``page_limit_reached``, after handing over all that they held: a loop that ends
        without an error has seen the whole list. ``max_pages`` is a whole number, 1 or more;
        anything else is a ``ValueError`` at the call."""
        if not isinstance(max_pages, int) or isinstance(max_pages, bool) or max_pages < 1:
            raise ValueError("max_pages must be a whole number, 1 or more")
        # apart, since the body of a generator, its checks too, runs only at the first item
        return self._pages(query, max_pages)

    def _pages(
        self, query: s.ListActionsQuery | None, max_pages: int
    ) -> Iterator[s.ActionStatusV1]:
        followed: set[str] = set()
        cursor: str | None = None
        for _ in range(max_pages):
            q: dict[str, object] = {k: v for k, v in (query or {}).items() if k != "cursor"}
            if cursor is not None:
                q["cursor"] = cursor
            page = cast("s.ListActionsResponse", self._get("/v1/actions", q))
            # A page that is not an object with a list in ``data`` and a text or null cursor is
            # the server's mistake, not a crash in the caller's loop (R6PY-5).
            data = page.get("data") if isinstance(page, dict) else None
            cursor = page.get("next_cursor") if isinstance(page, dict) else None
            if not isinstance(data, list) or not (cursor is None or isinstance(cursor, str)):
                raise LevyrailError(
                    status=200, code="invalid_response", retryable=False, attempts=1
                )
            yield from data
            if cursor is None:
                return
            # An empty cursor, or one already followed, would loop for ever: the server is wrong.
            if cursor == "" or cursor in followed:
                raise LevyrailError(
                    status=200, code="invalid_response", retryable=False, attempts=1
                )
            followed.add(cursor)
        stopped = (
            f"list_all stopped at its limit, max_pages={max_pages}, and the list is not complete."
        )
        remedy = "Pass a larger max_pages to read more."
        error = LevyrailError(
            status=200,
            code="page_limit_reached",
            retryable=False,
            attempts=1,
            title=stopped,
            remediation=remedy,
        )
        # the SDK's own words, nothing of the server's, so the message may say them
        error.args = (f"{error.code}: {stopped} {remedy}",)
        raise error

    def receipt(self, action_id: str) -> s.ActionReceiptV1:
        return cast("s.ActionReceiptV1", self._get("/v1/actions/{id}/receipt", None, action_id))

    def confirmations(self, action_id: str) -> s.ConfirmationList:
        """Which side confirmed the receipt (spec 6.6j, ADR-034 section 3): every
        confirmation and withdrawal, oldest first, and the state of each confirmation. A
        confirmation is a person's statement that Levyrail recorded; it adds no verification.
        ``active`` means not withdrawn: it is of the row's ``receipt_version``, which may not be the
        receipt's current one (the README says how to compare). A withdrawn one still has a valid
        signature. No API key can make one."""
        path = "/v1/actions/{id}/confirmations"
        return cast("s.ConfirmationList", self._get(path, None, check_id(action_id)))

    def evidence_pack(self, action_id: str) -> bytes:
        """The receipt's evidence pack (spec 6.6i, ADR-034 section 4): the ZIP's bytes, at
        most 25 MiB, as the API sent them. Nothing in it is checked here."""
        return self._pack("/v1/actions/{id}/evidence-pack", action_id)

    def cancel(
        self, action_id: str, body: s.CancelActionRequest | None = None
    ) -> s.CancelActionResponse:
        """No key (cancel is idempotent by its action): so no automatic resend."""
        return cast(
            "s.CancelActionResponse", self._post("/v1/actions/{id}/cancel", body, action_id)
        )

    def undo(
        self,
        action_id: str,
        body: s.UndoActionRequest | None = None,
        *,
        idempotency_key: str | None = None,
    ) -> s.UndoActionResponse:
        """Propose the undo of an action (spec 4.1b, ADR-020): a new action that reverses
        it, through approval and verification like any other. An agent key, for its own actions;
        a person's key for managed ones. ``summary`` is shown to the approver."""
        path = "/v1/actions/{id}/undo"
        return cast(
            "s.UndoActionResponse", self._post(path, body, action_id, True, idempotency_key)
        )

    def decide(self, action_id: str, body: s.DecisionRequest) -> s.DecisionResponse:
        """A human key. Approve or reject the snapshot hash the approver was shown."""
        path = "/v1/approvals/{id}/decision"
        return cast("s.DecisionResponse", self._post(path, body, action_id))

    def issue_execution_token(
        self,
        action_id: str,
        body: s.ExecutionTokenRequest | None = None,
        *,
        idempotency_key: str | None = None,
    ) -> s.ExecutionTokenResponse:
        """Permission to execute: one token per action, ever (spec 4.2)."""
        path = "/v1/actions/{id}/execution-token"
        return cast(
            "s.ExecutionTokenResponse", self._post(path, body, action_id, True, idempotency_key)
        )

    def report_result(
        self, action_id: str, body: s.ReportResultRequest, *, idempotency_key: str | None = None
    ) -> s.ReportResultResponse:
        """What happened, by the execution token (spec 4.3). A timeout is settled by reading."""
        path = "/v1/actions/{id}/result"
        return cast(
            "s.ReportResultResponse", self._post(path, body, action_id, True, idempotency_key)
        )

    def resolve_unknown(
        self, action_id: str, body: s.ResolveUnknownRequest
    ) -> s.ResolveUnknownResponse:
        """A human key settles an ``UNKNOWN`` outcome (spec 4.7)."""
        path = "/v1/actions/{id}/resolution"
        return cast("s.ResolveUnknownResponse", self._post(path, body, action_id))


class Budget(_Routes):
    def get(self, query: s.GetBudgetQuery | None = None) -> s.BudgetStatus:
        return cast("s.BudgetStatus", self._get("/v1/budget", query))


class Policy(_Routes):
    def get(self) -> s.PolicyVersion:
        return cast("s.PolicyVersion", self._get("/v1/policy"))

    def publish(self, body: s.PublishPolicyRequest) -> s.PublishPolicyResponse:
        """A human key with ``policies:write``. No key: a second publish is a second version."""
        return cast("s.PublishPolicyResponse", self._post("/v1/policy/versions", body))

    def put(self, body: s.PutPolicyRequest) -> s.PublishPolicyResponse:
        """Publish only if the org is still at ``if_version`` (``None``: no policy yet); a person
        only (spec 4.5b). A ``409 policy_version_conflict`` wrote nothing: read the policy
        and decide again. Never sent again by itself."""
        return cast("s.PublishPolicyResponse", self._put("/v1/policy", body))


class KillSwitch(_Routes):
    def get(self) -> s.KillSwitchStatus:
        return cast("s.KillSwitchStatus", self._get("/v1/kill-switch"))

    def set(self, body: s.SetKillSwitchRequest) -> s.KillSwitchRecord:
        """A human key with ``kill_switch:write``. Not sent again without a key (the safe side)."""
        return cast("s.KillSwitchRecord", self._post("/v1/kill-switch", body))


class Usage(_Routes):
    def get(self) -> s.UsageResponse:
        return cast("s.UsageResponse", self._get("/v1/usage"))


class Anomaly(_Routes):
    """The anomaly alerts and their settings (spec 4.6a): a person's key, not an agent's."""

    def alerts(self) -> s.AnomalyAlertList:
        return cast("s.AnomalyAlertList", self._get("/v1/anomaly/alerts"))

    def settings(self) -> s.AnomalySettings:
        return cast("s.AnomalySettings", self._get("/v1/anomaly/settings"))

    def set_settings(self, body: s.SetAnomalySettingsRequest) -> s.AnomalySettings:
        """The whole object replaces the settings; the last save wins. ``service_unavailable``
        means nothing was changed. Not sent again without a key (the safe side)."""
        return cast("s.AnomalySettings", self._put("/v1/anomaly/settings", body))


class Verifications(_Routes):
    """The two verification routes as one port (the verify-after core takes it, ADR-033 §2.1).
    ``Client.verify`` and ``Client.get_verification`` are the same calls by ADR-032 §5's names."""

    def create(
        self, body: s.CreateVerificationRequest, *, idempotency_key: str | None = None
    ) -> s.VerificationV1:
        return cast(
            "s.VerificationV1",
            self._post("/v1/verifications", body, None, True, idempotency_key),
        )

    def get(self, verification_id: str) -> s.VerificationV1:
        return cast("s.VerificationV1", self._get("/v1/verifications/{id}", None, verification_id))


class Client:
    """The public v1 API. The key decides the tenant (spec 1.4): nothing in a call does.

    ``max_retries`` is a whole number from 0 to 10, the times are milliseconds up to one day
    (``timeout_ms`` at least 1); ``base_url`` is ``https://`` (or ``http://`` to ``localhost``,
    ``127.0.0.1`` or ``[::1]``) with no user name, query or fragment. Anything else is a
    ``ValueError``.
    """

    def __init__(
        self,
        *,
        api_key: str,
        base_url: str = DEFAULT_BASE_URL,
        timeout_ms: float = 30_000,
        max_retries: int = 2,
        max_wait_ms: float = 10_000,
        now: Callable[[], float] | None = None,
        new_idempotency_key: Callable[[], str] | None = None,
        sleep: Callable[[float], None] | None = None,
    ) -> None:
        # only a string: the transport's no-credential value is for the public receipt alone
        if not isinstance(api_key, str):
            raise ValueError(
                "api_key must be a non-empty string of printable characters, no spaces"
            )
        sender = Sender(
            api_key=api_key,
            base_url=base_url,
            timeout_ms=timeout_ms,
            max_retries=max_retries,
            max_wait_ms=max_wait_ms,
            now=now,
            new_idempotency_key=new_idempotency_key,
            sleep=sleep,
        )
        self.actions = Actions(sender)
        self.budget = Budget(sender)
        self.policy = Policy(sender)
        self.kill_switch = KillSwitch(sender)
        self.usage = Usage(sender)
        self.anomaly = Anomaly(sender)
        self.verifications = Verifications(sender)

    def verify(
        self, body: s.CreateVerificationRequest, *, idempotency_key: str | None = None
    ) -> s.VerificationV1:
        """Verify only (spec 4.20, ADR-032 section 5): the agent acted with its own tools,
        Levyrail reads the source and answers a verdict. Only ``VERIFIED`` means it happened as
        claimed; never repeat the write after another answer. ``201`` with the verdict, or ``202``
        (``state: "reading"``): read it again with ``get_verification``. The SDK makes the key."""
        # ADR-032 section 3.2: the library names itself, unless the caller already did
        external = dict(body.get("external") or {})
        external.setdefault("source", "sdk_python")
        sent = cast("s.CreateVerificationRequest", {**body, "external": external})
        return self.verifications.create(sent, idempotency_key=idempotency_key)

    def get_verification(self, verification_id: str) -> s.VerificationV1:
        return self.verifications.get(verification_id)

    def get_verification_confirmations(self, verification_id: str) -> s.ConfirmationList:
        """A verification's confirmations, as ``actions.confirmations``."""
        path = "/v1/verifications/{id}/confirmations"
        return cast(
            "s.ConfirmationList", self.verifications._get(path, None, check_id(verification_id))
        )

    def get_verification_evidence_pack(self, verification_id: str) -> bytes:
        """A verification's evidence pack, as ``actions.evidence_pack``."""
        path = "/v1/verifications/{id}/evidence-pack"
        return self.verifications._pack(path, verification_id)

    def __repr__(self) -> str:  # never the key
        return "Client(<api key hidden>)"
