"""The client against a fake transport: what it sends, what it returns, what it raises, and above
all what it will and will not send twice (docs/api-spec-v1.md sections 1.6 and 1.8)."""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

import pytest

from levyrail import (
    Client,
    HttpRequest,
    HttpResponse,
    LevyrailError,
    LevyrailNetworkError,
    TransportError,
)

KEY = "lr_test_abcd1234_" + "A" * 43
ID = "01900000-0000-7000-8000-000000000000"
PROPOSE = {
    "type": "http.request",
    "payload": {"method": "POST", "url": "https://api.example.com/v1/orders", "summary": "x"},
    "estimate": {"amount_micros": "250000", "currency": "USD"},
    "expires_at": "2026-12-11T10:00:00Z",
}

Reply = HttpResponse | TransportError


def reply(body: object, status: int = 200, **headers: str) -> HttpResponse:
    raw = body if isinstance(body, bytes) else json.dumps(body).encode()
    return HttpResponse(status, {k.lower().replace("_", "-"): v for k, v in headers.items()}, raw)


def problem(
    status: int, code: str, retryable: bool, extra: dict[str, Any] | None = None, **headers: str
) -> HttpResponse:
    body = {"type": "t", "title": code, "status": status, "code": code, "retryable": retryable}
    return reply({**body, **(extra or {})}, status, **headers)


class Fake:
    def __init__(self, replies: list[Reply]) -> None:
        self.replies = list(replies)
        self.seen: list[HttpRequest] = []
        self.slept: list[float] = []

    def transport(self, request: HttpRequest) -> HttpResponse:
        self.seen.append(request)
        if not self.replies:
            raise AssertionError("no reply left")
        nxt = self.replies.pop(0)
        if isinstance(nxt, TransportError):
            raise nxt
        return nxt

    def client(self, **over: Any) -> Client:
        counter = iter(range(1, 1000))
        options: dict[str, Any] = {
            "base_url": "https://api.example.test/",
            "transport": self.transport,
            "sleep": self.slept.append,
            "new_idempotency_key": lambda: f"key-{next(counter)}",
        }
        options.update(over)
        return Client(KEY, **options)


def down() -> TransportError:
    return TransportError(timed_out=False)


def body_of(request: HttpRequest) -> Any:
    return None if request.body is None else json.loads(request.body)


class TestWhatARequestLooksLike:
    def test_bearer_json_in_and_out_and_no_double_slash(self) -> None:
        fake = Fake([reply({"action_id": ID}, 201)])
        fake.client().actions.propose(PROPOSE)
        (sent,) = fake.seen
        assert sent.url == "https://api.example.test/v1/actions"
        assert sent.method == "POST"
        assert sent.headers["Authorization"] == f"Bearer {KEY}"
        assert sent.headers["Accept"] == "application/json"
        assert sent.headers["Content-Type"] == "application/json"
        assert body_of(sent) == PROPOSE

    def test_a_key_is_sent_on_routes_that_create_and_not_on_reads_or_a_cancel(self) -> None:
        fake = Fake([reply({}, 201), reply({}), reply({}), reply({}), reply({}), reply({})])
        client = fake.client()
        client.actions.propose(PROPOSE)
        client.actions.get(ID)
        client.actions.cancel(ID)
        client.actions.decide(ID, {"decision": "approve", "snapshot_hash": "a" * 64})
        client.actions.issue_execution_token(ID)
        client.actions.report_result(ID, {"execution_token": "t", "outcome": "unknown"})
        keys = [r.headers.get("Idempotency-Key") for r in fake.seen]
        assert keys == ['"key-1"', None, None, None, '"key-2"', '"key-3"']
        assert [r.url.removeprefix("https://api.example.test") for r in fake.seen][1:4] == [
            f"/v1/actions/{ID}",
            f"/v1/actions/{ID}/cancel",
            f"/v1/approvals/{ID}/decision",
        ]

    def test_a_key_with_a_quote_or_a_backslash_is_written_as_an_escaped_string(self) -> None:
        fake = Fake([reply({}, 201)])
        fake.client().actions.propose(PROPOSE, idempotency_key='run "7" a\\b')
        assert fake.seen[0].headers["Idempotency-Key"] == '"run \\"7\\" a\\\\b"'

    def test_a_new_key_for_each_call_and_the_callers_own_honoured(self) -> None:
        fake = Fake([reply({}, 201)] * 3)
        client = fake.client()
        client.actions.propose(PROPOSE)
        client.actions.propose(PROPOSE)
        client.actions.propose(PROPOSE, idempotency_key="mine-1")
        assert [r.headers["Idempotency-Key"] for r in fake.seen] == [
            '"key-1"',
            '"key-2"',
            '"mine-1"',
        ]
        for bad in ("x" * 256, "tab\there", "é"):
            with pytest.raises(TypeError):
                client.actions.propose(PROPOSE, idempotency_key=bad)
        assert len(fake.seen) == 3  # a refused key sends nothing

    def test_the_default_key_is_a_uuid(self) -> None:
        fake = Fake([reply({}, 201)])
        Client(KEY, transport=fake.transport).actions.propose(PROPOSE)
        assert fake.seen[0].url == "https://api.levyrail.com/v1/actions"
        assert fake.seen[0].headers["Idempotency-Key"].strip('"').count("-") == 4

    def test_the_query_is_encoded_and_leaves_out_what_is_missing(self) -> None:
        fake = Fake([reply({"data": [], "next_cursor": None})])
        fake.client().actions.list(type="http.request", limit=5, cursor="a b&c")
        assert fake.seen[0].url == (
            "https://api.example.test/v1/actions?type=http.request&limit=5&cursor=a%20b%26c"
        )

    def test_a_slash_in_a_query_value_is_encoded_too(self) -> None:
        fake = Fake([reply({})])
        fake.client().actions.list(cursor="a/b+c")
        assert fake.seen[0].url.endswith("?cursor=a%2Fb%2Bc")

    def test_a_bool_is_not_a_query_value(self) -> None:
        fake = Fake([reply({})])
        fake.client()._send("GET", "/v1/x", query={"a": True, "b": 0, "c": None, "d": "x"})
        assert fake.seen[0].url.endswith("/v1/x?b=0&d=x")

    def test_every_operation_goes_to_its_path(self) -> None:
        fake = Fake([reply({}) for _ in range(10)])
        c = fake.client()
        c.actions.receipt(ID)
        c.actions.issue_execution_token(ID, {"ttl_seconds": 60})
        c.actions.report_result(ID, {"execution_token": "t", "outcome": "unknown"})
        c.actions.resolve_unknown(ID, {"resolution": "confirmed_not_written", "note": "n"})
        c.budget.get(currency="USD")
        c.policy.get()
        c.policy.publish({"document": {}})
        c.kill_switch.get()
        c.kill_switch.set({"scope": "org", "state": "on", "reason": "stop"})
        c.usage.get()
        assert [
            f"{r.method} {r.url.removeprefix('https://api.example.test')}" for r in fake.seen
        ] == [
            f"GET /v1/actions/{ID}/receipt",
            f"POST /v1/actions/{ID}/execution-token",
            f"POST /v1/actions/{ID}/result",
            f"POST /v1/actions/{ID}/resolution",
            "GET /v1/budget?currency=USD",
            "GET /v1/policy",
            "POST /v1/policy/versions",
            "GET /v1/kill-switch",
            "POST /v1/kill-switch",
            "GET /v1/usage",
        ]
        assert body_of(fake.seen[1]) == {"ttl_seconds": 60}

    def test_an_id_cannot_climb_out_of_its_path(self) -> None:
        fake = Fake([reply({})])
        fake.client().actions.get("../admin?x=1")
        assert fake.seen[0].url == "https://api.example.test/v1/actions/..%2Fadmin%3Fx%3D1"

    def test_a_key_that_is_not_a_token_is_refused_and_never_echoed(self) -> None:
        for bad in ("", " ", "lr key", "lr\nkey", "lr_é"):
            with pytest.raises(TypeError):
                Client(bad)
        with pytest.raises(TypeError) as caught:
            Client("secret value")
        assert "secret" not in str(caught.value)
        assert KEY not in repr(Client(KEY))


class TestWhatComesBack:
    def test_the_body_of_a_200_and_a_201(self) -> None:
        fake = Fake([reply({"a": 1}, 201), reply({"a": 1})])
        assert fake.client().actions.propose(PROPOSE) == {"a": 1}
        assert fake.client().usage.get() == {"a": 1}

    def test_an_empty_success_is_nothing(self) -> None:
        assert Fake([reply(b"", 204)]).client().usage.get() is None

    def test_a_problem_is_a_levyrail_error_with_its_code(self) -> None:
        fake = Fake(
            [
                problem(
                    400,
                    "validation_failed",
                    False,
                    {
                        "detail": "bad",
                        "remediation": "fix it",
                        "errors": [{"path": "/payload", "message": "required"}, {"nope": 1}, "x"],
                    },
                )
            ]
        )
        with pytest.raises(LevyrailError) as caught:
            fake.client().actions.propose(PROPOSE)
        e = caught.value
        assert (e.status, e.code, e.retryable, e.title, e.detail, e.remediation, e.attempts) == (
            400,
            "validation_failed",
            False,
            "validation_failed",
            "bad",
            "fix it",
            1,
        )
        assert [(f.path, f.message) for f in e.errors or ()] == [("/payload", "required")]
        assert KEY not in repr(e) + str(e)

    def test_a_code_it_has_never_heard_of_and_a_problem_with_no_extras(self) -> None:
        fake = Fake(
            [problem(409, "brand_new_code", False), problem(400, "x", False, {"errors": "no"})]
        )
        with pytest.raises(LevyrailError) as caught:
            fake.client().actions.cancel(ID)
        assert (caught.value.code, caught.value.status, caught.value.errors) == (
            "brand_new_code",
            409,
            None,
        )
        with pytest.raises(LevyrailError) as again:
            fake.client().usage.get()
        assert again.value.errors is None
        bare = reply({"type": "t", "status": 400, "code": "x", "retryable": False}, 400)
        with pytest.raises(LevyrailError) as untitled:
            Fake([bare]).client().usage.get()
        assert untitled.value.title is None

    def test_an_error_without_a_problem_is_unknown_and_a_bad_success_is_invalid(self) -> None:
        fake = Fake(
            [
                reply(b"<html>bad gateway</html>", 500),
                reply(b"<html>hello</html>", 200),
                reply(b"", 404),
                reply([1], 400),
            ]
        )
        client = fake.client()
        results = []
        for _ in range(4):
            with pytest.raises(LevyrailError) as caught:
                client.usage.get()
            results.append((caught.value.code, caught.value.status, caught.value.retryable))
        assert results == [
            ("unknown", 500, False),
            ("invalid_response", 200, False),
            ("unknown", 404, False),
            ("unknown", 400, False),
        ]

    def test_only_a_2xx_is_a_success(self) -> None:
        for status in (199, 300, 301, 302):
            with pytest.raises(LevyrailError) as caught:
                Fake([reply({"a": 1}, status)]).client(max_retries=0).usage.get()
            assert (caught.value.code, caught.value.status) == ("unknown", status)
        for status in (200, 201, 204, 299):
            assert Fake([reply({"a": 1}, status)]).client().usage.get() == {"a": 1}

    def test_only_true_is_retryable(self) -> None:
        for flag in ("yes", 1, [1], {"a": 1}, "true", None):
            problem_body = {
                "type": "t",
                "title": "t",
                "status": 503,
                "code": "x",
                "retryable": flag,
            }
            fake = Fake([reply(problem_body, 503), reply({"ok": 1})])
            with pytest.raises(LevyrailError) as caught:
                fake.client().usage.get()
            assert (caught.value.retryable, caught.value.attempts) == (False, 1), repr(flag)
            assert len(fake.seen) == 1

    def test_a_retry_after_on_an_unexplained_error_is_kept(self) -> None:
        with pytest.raises(LevyrailError) as caught:
            Fake([reply(b"slow down", 429, retry_after="3600")]).client().usage.get()
        assert (caught.value.code, caught.value.retry_after_seconds) == ("unknown", 3600)

    def test_a_retry_after_is_whole_seconds_of_at_most_nine_digits_and_may_have_spaces(
        self,
    ) -> None:
        huge = Fake(
            [problem(429, "rate_limited", True, retry_after="1234567890"), reply({"ok": 1})]
        )
        assert huge.client().usage.get() == {"ok": 1}  # not read as seconds: the back-off applies
        assert len(huge.slept) == 1
        assert 0.1 <= huge.slept[0] <= 0.3
        spaced = Fake([problem(429, "rate_limited", True, retry_after=" 3 "), reply({"ok": 1})])
        assert spaced.client().usage.get() == {"ok": 1}
        assert spaced.slept == [3.0]

    def test_a_body_that_is_not_utf8_is_read_not_crashed_on(self) -> None:
        with pytest.raises(LevyrailError) as caught:
            Fake([reply(b"\xff\xfe", 500)]).client().usage.get()
        assert caught.value.code == "unknown"

    def test_list_all_follows_next_cursor_to_the_end(self) -> None:
        def page(data: list[int], cursor: str | None) -> HttpResponse:
            return reply({"data": [{"n": n} for n in data], "next_cursor": cursor})

        fake = Fake([page([1, 2], "c1"), page([3], "c2"), page([], None)])
        got = list(fake.client().actions.list_all(type="http.request"))
        assert got == [{"n": 1}, {"n": 2}, {"n": 3}]
        assert [r.url.split("?")[1] for r in fake.seen] == [
            "type=http.request",
            "type=http.request&cursor=c1",
            "type=http.request&cursor=c2",
        ]


class TestWhatItWillSendAgainAndWhatNever:
    def test_a_get_after_a_network_error(self) -> None:
        fake = Fake([down(), reply({"plan": "free"})])
        assert fake.client().usage.get() == {"plan": "free"}
        assert len(fake.seen) == 2
        assert len(fake.slept) == 1

    def test_a_create_is_resent_with_the_same_key_and_body(self) -> None:
        fake = Fake([down(), problem(503, "service_unavailable", True), reply({"ok": 1}, 201)])
        assert fake.client().actions.propose(PROPOSE) == {"ok": 1}
        assert len(fake.seen) == 3
        assert {r.headers["Idempotency-Key"] for r in fake.seen} == {'"key-1"'}
        assert len({r.body for r in fake.seen}) == 1

    @pytest.mark.parametrize(
        "run",
        [
            lambda c: c.actions.cancel(ID),
            lambda c: c.actions.decide(ID, {"decision": "approve", "snapshot_hash": "a" * 64}),
            lambda c: c.kill_switch.set({"scope": "org", "state": "on", "reason": "x"}),
        ],
    )
    def test_a_change_without_a_key_is_never_resent_and_says_the_outcome_is_unknown(
        self, run: Callable[[Client], object]
    ) -> None:
        fake = Fake([down(), reply({})])
        with pytest.raises(LevyrailNetworkError) as caught:
            run(fake.client())
        e = caught.value
        assert (e.outcome_unknown, e.timed_out, e.attempts) == (True, False, 1)
        assert len(fake.seen) == 1

    def test_a_retryable_problem_on_a_change_without_a_key_is_not_resent(self) -> None:
        fake = Fake([problem(503, "service_unavailable", True), reply({})])
        with pytest.raises(LevyrailError) as caught:
            fake.client().actions.cancel(ID)
        assert (caught.value.code, caught.value.retryable, caught.value.attempts) == (
            "service_unavailable",
            True,
            1,
        )
        assert len(fake.seen) == 1

    def test_the_outcome_is_not_unknown_when_there_was_a_key_or_it_was_a_read(self) -> None:
        fake = Fake([down(), down(), down()])
        with pytest.raises(LevyrailNetworkError) as post:
            fake.client(max_retries=2).actions.propose(PROPOSE)
        assert (post.value.outcome_unknown, post.value.attempts) == (False, 3)
        with pytest.raises(LevyrailNetworkError) as get:
            Fake([down()]).client(max_retries=0).usage.get()
        assert get.value.outcome_unknown is False

    def test_a_problem_that_is_not_retryable_is_never_retried(self) -> None:
        fake = Fake([problem(409, "idempotency_key_mismatch", False), reply({}, 201)])
        with pytest.raises(LevyrailError) as caught:
            fake.client().actions.propose(PROPOSE)
        assert (caught.value.code, caught.value.attempts) == ("idempotency_key_mismatch", 1)
        assert len(fake.seen) == 1

    def test_it_waits_what_retry_after_says_and_leaves_a_long_one_to_the_caller(self) -> None:
        fake = Fake([problem(429, "rate_limited", True, retry_after="3"), reply({"ok": 1})])
        assert fake.client().usage.get() == {"ok": 1}
        assert fake.slept == [3.0]
        long = Fake([problem(429, "rate_limited", True, retry_after="3600"), reply({})])
        with pytest.raises(LevyrailError) as caught:
            long.client().usage.get()
        assert (caught.value.code, caught.value.retry_after_seconds, caught.value.attempts) == (
            "rate_limited",
            3600,
            1,
        )
        assert (len(long.seen), long.slept) == (1, [])
        odd = Fake(
            [
                problem(429, "rate_limited", True, retry_after="Wed, 21 Oct 2026 07:28:00 GMT"),
                reply({}),
            ]
        )
        odd.client().usage.get()
        assert len(odd.slept) == 1  # not whole seconds: the back-off applies

    def test_a_bare_gateway_error_is_retried_on_a_read_and_stops_after_max_retries(self) -> None:
        bad: Reply = reply(b"bad gateway", 502)
        fake = Fake([bad, bad, bad, reply({})])
        with pytest.raises(LevyrailError) as caught:
            fake.client().usage.get()
        assert (caught.value.code, caught.value.status, caught.value.attempts) == (
            "unknown",
            502,
            3,
        )
        assert len(fake.seen) == 3
        with_header = Fake([reply(b"x", 503, retry_after="1"), reply({"ok": 1})])
        assert with_header.client().usage.get() == {"ok": 1}

    def test_a_timeout_says_so(self) -> None:
        fake = Fake([TransportError(timed_out=True)])
        with pytest.raises(LevyrailNetworkError) as caught:
            fake.client(max_retries=0).actions.cancel(ID)
        assert (caught.value.timed_out, caught.value.outcome_unknown) == (True, True)
        assert "timed out" in str(caught.value)

    def test_the_timeout_and_the_default_sleep_are_passed_through(self) -> None:
        fake = Fake([reply({})])
        fake.client(timeout_ms=1500).usage.get()
        assert fake.seen[0].timeout_s == 1.5
        slow = Fake([down(), reply({})])
        Client(KEY, transport=slow.transport, max_wait_ms=1).usage.get()  # really sleeps <= 1 ms
        assert len(slow.seen) == 2
