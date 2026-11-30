"""The client against a fake transport: what it sends, what it returns, what it raises, and above
all what it will and will not send twice (docs/api-spec-v1.md sections 1.6 and 1.8)."""

from __future__ import annotations

import datetime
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
        # Reversal of an expectation of this unmerged branch (the id was percent-encoded and sent):
        # an id that is not a UUID is refused before anything is sent (independent review).
        fake = Fake([reply({})])
        with pytest.raises(TypeError):
            fake.client().actions.get("../admin?x=1")
        assert fake.seen == []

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
            # (a 3xx is a named refusal now, not an unexplained error: independent review)
            code = "unknown" if status == 199 else "unexpected_redirect"
            assert (caught.value.code, caught.value.status) == (code, status)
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
        # Reversal of an expectation of this unmerged branch ("not read as seconds: the back-off
        # applies"): the independent review showed it retried sooner than the server asked. What
        # cannot be read now ends the retrying (see TestRetryAfterThatIsADateOrCannotBeRead).
        huge = Fake(
            [problem(429, "rate_limited", True, retry_after="1234567890"), reply({"ok": 1})]
        )
        with pytest.raises(LevyrailError):
            huge.client().usage.get()
        assert (len(huge.seen), huge.slept) == (1, [])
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

    def test_a_create_with_a_key_that_ran_out_of_retries_is_an_unknown_outcome_and_gives_the_key(
        self,
    ) -> None:
        # Reversal of an expectation of this unmerged branch ("the outcome is not unknown when
        # there was a key"): the independent review showed it was wrong. Three attempts that got no
        # answer leave the outcome unknown whatever the key; the key is what lets the caller
        # resend safely, so it is handed back.
        fake = Fake([down(), down(), down()])
        with pytest.raises(LevyrailNetworkError) as post:
            fake.client(max_retries=2).actions.propose(PROPOSE)
        e = post.value
        assert (e.outcome_unknown, e.attempts, e.idempotency_key) == (True, 3, "key-1")
        again = Fake([reply({"action_id": ID}, 201)])
        again.client().actions.propose(PROPOSE, idempotency_key=e.idempotency_key)
        assert again.seen[0].headers["Idempotency-Key"] == '"key-1"'
        with pytest.raises(LevyrailNetworkError) as get:
            Fake([down()]).client(max_retries=0).usage.get()
        assert (get.value.outcome_unknown, get.value.idempotency_key) == (False, None)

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
        # Reversal of an expectation of this unmerged branch ("not whole seconds: the back-off
        # applies"): an HTTP date is read now.
        at = datetime.datetime(2026, 12, 1, 10, 0, 0, tzinfo=datetime.timezone.utc).timestamp()
        dated = Fake(
            [
                problem(429, "rate_limited", True, retry_after="Tue, 01 Dec 2026 10:00:03 GMT"),
                reply({}),
            ]
        )
        dated.client(now=lambda: at).usage.get()
        assert dated.slept == [3.0]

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


def limited(retry_after: str) -> HttpResponse:
    return problem(429, "rate_limited", True, retry_after=retry_after)


AT = datetime.datetime(2026, 12, 1, 10, 0, 0, tzinfo=datetime.timezone.utc).timestamp()


class TestGatewayErrorsOnChanges:
    @pytest.mark.parametrize("status", [500, 502, 503, 504])
    def test_a_bare_gateway_error_on_a_change_without_a_key_is_an_unknown_outcome(
        self, status: int
    ) -> None:
        fake = Fake([reply(b"gateway", status), reply({})])
        with pytest.raises(LevyrailError) as caught:
            fake.client().actions.cancel(ID)
        e = caught.value
        assert (e.code, e.status, e.outcome_unknown, e.idempotency_key, len(fake.seen)) == (
            "unknown",
            status,
            True,
            None,
            1,
        )

    def test_with_a_key_it_is_resent_and_when_the_retries_run_out_the_key_is_handed_back(
        self,
    ) -> None:
        bad: Reply = reply(b"gateway", 504)
        fake = Fake([bad, bad, bad])
        with pytest.raises(LevyrailError) as caught:
            fake.client().actions.propose(PROPOSE)
        e = caught.value
        assert (e.outcome_unknown, e.idempotency_key, e.attempts, len(fake.seen)) == (
            True,
            "key-1",
            3,
            3,
        )

    def test_a_bare_answer_that_is_not_a_server_error_says_not_done_and_a_read_is_nothing_to_settle(
        self,
    ) -> None:
        bad502: Reply = reply(b"gateway", 502)
        fake = Fake([reply(b"gateway", 404), bad502, bad502, bad502])
        client = fake.client()
        with pytest.raises(LevyrailError) as not_done:
            client.actions.cancel(ID)
        assert not_done.value.outcome_unknown is False
        with pytest.raises(LevyrailError) as read:
            client.usage.get()
        assert (read.value.code, read.value.attempts, read.value.outcome_unknown) == (
            "unknown",
            3,
            False,
        )

    def test_a_problem_the_api_itself_answered_is_not_an_unknown_outcome_and_still_has_the_key(
        self,
    ) -> None:
        fake = Fake([problem(503, "service_unavailable", True)] * 3)
        with pytest.raises(LevyrailError) as caught:
            fake.client().actions.propose(PROPOSE)
        e = caught.value
        assert (e.code, e.outcome_unknown, e.idempotency_key, e.attempts) == (
            "service_unavailable",
            False,
            "key-1",
            3,
        )
        # Reversal of an expectation of this unmerged branch (a success whose body cannot be read is
        # done: outcome_unknown False): the second independent review said an answer the SDK
        # cannot read leaves nothing to rely on. The remedy is the same as for no answer.
        broken = Fake([HttpResponse(201, {}, b"<html>")])
        with pytest.raises(LevyrailError) as bad:
            broken.client().actions.propose(PROPOSE)
        assert (bad.value.code, bad.value.outcome_unknown, bad.value.idempotency_key) == (
            "invalid_response",
            True,
            "key-1",
        )
        with pytest.raises(LevyrailError) as read_bad:
            Fake([HttpResponse(200, {}, b"<html>")]).client().usage.get()
        assert (read_bad.value.code, read_bad.value.outcome_unknown) == ("invalid_response", False)


class TestRetryAfterThatIsADateOrCannotBeRead:
    @pytest.mark.parametrize(
        ("header", "waited"),
        [
            ("Tue, 01 Dec 2026 10:00:03 GMT", 3.0),
            ("Tue, 01 Dec 2026 10:00:00 GMT", 0.0),
            ("Tue, 01 Dec 2026 09:59:00 GMT", 0.0),
            ("Mon, 30 Nov 2026 10:00:00 GMT", 0.0),
            (" 4 ", 4.0),
        ],
    )
    def test_a_date_is_waited_until_and_a_date_that_has_passed_is_no_wait(
        self, header: str, waited: float
    ) -> None:
        fake = Fake([limited(header), reply({})])
        fake.client(now=lambda: AT).usage.get()
        assert fake.slept == [waited]

    def test_a_date_is_rounded_up_to_a_whole_second(self) -> None:
        fake = Fake([limited("Tue, 01 Dec 2026 10:00:02 GMT"), reply({})])
        fake.client(now=lambda: AT + 0.5).usage.get()
        assert fake.slept == [2.0]

    def test_a_date_beyond_the_longest_wait_is_left_to_the_caller_with_its_seconds(self) -> None:
        fake = Fake([limited("Tue, 01 Dec 2026 11:00:00 GMT"), reply({})])
        with pytest.raises(LevyrailError) as caught:
            fake.client(now=lambda: AT).usage.get()
        assert (caught.value.retry_after_seconds, len(fake.seen)) == (3600, 1)

    @pytest.mark.parametrize(
        "header",
        [
            "soon",
            "",
            "-1",
            "1.5",
            "1e3",
            "1234567890",
            "Tuesday, 01-Dec-26 10:00:03 GMT",
            "Tue Dec  1 10:00:03 2026",
            "Tue, 01 Dec 2026 10:00:03 PST",
            "Tue, 31 Feb 2026 10:00:03 GMT",
            "Tue, 01 Dec 2026 25:00:03 GMT",
        ],
    )
    def test_a_retry_after_that_cannot_be_read_ends_the_retrying(self, header: str) -> None:
        fake = Fake([limited(header), reply({})])
        with pytest.raises(LevyrailError) as caught:
            fake.client(now=lambda: AT).usage.get()
        assert (caught.value.code, caught.value.retry_after_seconds) == ("rate_limited", None)
        assert (len(fake.seen), fake.slept) == (1, [])

    def test_the_same_for_a_bare_gateway_answer(self) -> None:
        fake = Fake([reply(b"x", 503, retry_after="soon"), reply({})])
        with pytest.raises(LevyrailError):
            fake.client(now=lambda: AT).usage.get()
        assert len(fake.seen) == 1


class TestNothingIsSentWhereTheCallerDidNotNameIt:
    @pytest.mark.parametrize("status", [300, 301, 302, 303, 307, 308, 399])
    def test_a_redirect_is_refused_whatever_the_method_and_the_key(self, status: int) -> None:
        fake = Fake([reply(b"", status, location="/v1/kill-switch"), reply({})])
        with pytest.raises(LevyrailError) as caught:
            fake.client().actions.propose(PROPOSE)
        e = caught.value
        assert (e.code, e.status, e.retryable, e.outcome_unknown, e.attempts) == (
            "unexpected_redirect",
            status,
            False,
            False,
            1,
        )
        assert len(fake.seen) == 1

    @pytest.mark.parametrize(
        "bad",
        [
            "..",
            ".",
            "",
            "a/b",
            "x?y=1",
            "%2e%2e",
            " ",
            ID + "/..",
            "../" + ID,
            ID[1:],
            ID.replace("-", ""),
            "01900000-0000-7000-8000-00000000000g",
        ],
    )
    def test_an_id_that_is_not_a_uuid_is_refused_before_anything_is_sent(self, bad: str) -> None:
        fake = Fake([reply({})])
        c = fake.client()
        calls: list[Callable[[], object]] = [
            lambda: c.actions.get(bad),
            lambda: c.actions.receipt(bad),
            lambda: c.actions.cancel(bad),
            lambda: c.actions.decide(bad, {"decision": "approve", "snapshot_hash": "a" * 64}),
            lambda: c.actions.issue_execution_token(bad),
            lambda: c.actions.report_result(bad, {"outcome": "succeeded"}),
            lambda: c.actions.resolve_unknown(bad, {"resolution": "confirmed_executed"}),
        ]
        for call in calls:
            with pytest.raises(TypeError):
                call()
        assert fake.seen == []

    def test_a_uuid_in_either_case_is_an_id(self) -> None:
        hex_id = "0190000a-aaaa-7bbb-8ccc-00000000000d"
        fake = Fake([reply({}), reply({})])
        fake.client().actions.get(hex_id.upper())
        fake.client().actions.get(hex_id)
        assert [r.url.rsplit("/", 1)[1] for r in fake.seen] == [hex_id.upper(), hex_id]


class TestAServerThatRepeatsItselfDoesNotLoopTheSdk:
    @staticmethod
    def page(data: list[int], cursor: str | None) -> HttpResponse:
        return reply({"data": data, "next_cursor": cursor})

    def test_it_stops_at_a_cursor_it_already_followed_after_what_the_pages_held(self) -> None:
        fake = Fake([self.page([1], "c1"), self.page([2], "c1"), self.page([3], "c1")])
        got: list[object] = []
        with pytest.raises(LevyrailError) as caught:
            for item in fake.client().actions.list_all():
                got.append(item)
        assert (caught.value.code, caught.value.retryable) == ("invalid_response", False)
        assert (got, len(fake.seen)) == ([1, 2], 2)

    def test_it_stops_at_an_empty_cursor(self) -> None:
        fake = Fake([self.page([1], ""), self.page([2], None)])
        with pytest.raises(LevyrailError) as caught:
            list(fake.client().actions.list_all())
        assert (caught.value.code, len(fake.seen)) == ("invalid_response", 1)


class TestOptionsThatWouldResendWithoutEnd:
    @pytest.mark.parametrize("value", [float("nan"), float("inf"), -1, 1.5, 11, "2", True, None])
    def test_a_retry_count_that_is_not_a_small_whole_number(self, value: Any) -> None:
        with pytest.raises(TypeError):
            Fake([]).client(max_retries=value)

    @pytest.mark.parametrize("value", [float("nan"), float("inf"), -1, "5", True, None])
    def test_a_longest_wait_that_is_not_a_finite_number(self, value: Any) -> None:
        with pytest.raises(TypeError):
            Fake([]).client(max_wait_ms=value)

    @pytest.mark.parametrize("value", [float("nan"), float("inf"), -1, 0, "5", True, None])
    def test_a_timeout_that_is_not_a_finite_number_of_at_least_one(self, value: Any) -> None:
        with pytest.raises(TypeError):
            Fake([]).client(timeout_ms=value)

    def test_the_edges_that_are_fine(self) -> None:
        Fake([]).client(max_retries=0, max_wait_ms=0, timeout_ms=1)
        Fake([]).client(max_retries=10)


class TestAnAnswerThatIsTooBig:
    def test_over_one_mebibyte_is_not_used_by_length_or_by_what_was_read(self) -> None:
        big = b"x" * 1_048_577
        fake = Fake(
            [
                HttpResponse(500, {}, big),
                HttpResponse(200, {"content-length": "2000000"}, b"{}"),
                HttpResponse(200, {}, json.dumps({"filler": "y" * 1_048_577}).encode()),
            ]
        )
        client = fake.client()
        for status in (500, 200, 200):
            with pytest.raises(LevyrailError) as caught:
                client.usage.get()
            e = caught.value
            assert (e.code, e.status, e.retryable) == ("invalid_response", status, False)

    def test_it_says_the_same_as_any_gateway_answer_about_a_change(self) -> None:
        big = b"x" * 1_048_577
        fake = Fake(
            [HttpResponse(502, {}, big), HttpResponse(200, {}, big), HttpResponse(404, {}, big)]
        )
        client = fake.client()
        flags = []
        for _ in range(3):
            with pytest.raises(LevyrailError) as caught:
                client.actions.cancel(ID)
            flags.append(caught.value.outcome_unknown)
        assert flags == [True, True, False]  # 502 and an unreadable 200 are unknown, a 404 is not

    def test_a_content_length_that_is_not_a_number_is_ignored(self) -> None:
        fake = Fake([HttpResponse(200, {"content-length": "many"}, b"{}")])
        assert fake.client().usage.get() == {}

    def test_exactly_one_mebibyte_is_read(self) -> None:
        exact = json.dumps({"filler": "y" * (1_048_576 - 13)}, separators=(",", ":")).encode()
        assert len(exact) == 1_048_576
        fake = Fake(
            [
                HttpResponse(200, {"content-length": "1048576"}, b"{}"),
                HttpResponse(200, {}, exact),
            ]
        )
        client = fake.client()
        assert client.usage.get() == {}
        assert client.usage.get()["filler"].startswith("y")


class TestAnEarlierAttemptThatGotNoAnswerIsNotForgotten:
    def test_a_later_problem_does_not_make_the_outcome_known(self) -> None:
        fake = Fake(
            [down(), problem(429, "rate_limited", True), problem(429, "rate_limited", True)]
        )
        with pytest.raises(LevyrailError) as caught:
            fake.client().actions.propose(PROPOSE)
        e = caught.value
        assert (e.code, e.attempts, e.outcome_unknown, e.idempotency_key) == (
            "rate_limited",
            3,
            True,
            "key-1",
        )

    @pytest.mark.parametrize(
        "last",
        [
            problem(409, "idempotency_key_mismatch", False),
            HttpResponse(201, {}, b"<html>"),
            reply(b"", 307, location="/x"),
            reply(b"not here", 404),
        ],
        ids=["conflict", "unreadable", "redirect", "bare 404"],
    )
    def test_after_a_problem_an_unreadable_answer_a_redirect_or_a_bare_error(
        self, last: HttpResponse
    ) -> None:
        fake = Fake([down(), last])
        with pytest.raises(LevyrailError) as caught:
            fake.client().actions.propose(PROPOSE)
        assert (caught.value.attempts, caught.value.outcome_unknown) == (2, True)

    def test_after_an_answer_that_is_too_big(self) -> None:
        fake = Fake([down(), HttpResponse(404, {}, b"x" * 1_048_577)])
        with pytest.raises(LevyrailError) as caught:
            fake.client().actions.propose(PROPOSE)
        assert (caught.value.code, caught.value.attempts, caught.value.outcome_unknown) == (
            "invalid_response",
            2,
            True,
        )

    def test_after_a_bare_gateway_error(self) -> None:
        fake = Fake([reply(b"gateway", 502), problem(400, "validation_failed", False)])
        with pytest.raises(LevyrailError) as caught:
            fake.client().actions.propose(PROPOSE)
        assert (caught.value.code, caught.value.attempts, caught.value.outcome_unknown) == (
            "validation_failed",
            2,
            True,
        )

    def test_not_invented_for_a_clean_refusal_or_a_read(self) -> None:
        with pytest.raises(LevyrailError) as clean:
            Fake([problem(400, "validation_failed", False)]).client().actions.propose(PROPOSE)
        assert (clean.value.attempts, clean.value.outcome_unknown) == (1, False)
        with pytest.raises(LevyrailError) as read:
            Fake([down(), problem(400, "validation_failed", False)]).client().usage.get()
        assert (read.value.attempts, read.value.outcome_unknown) == (2, False)


class TestWhereTheKeyMayBeSentAndNumbersThatWouldNotWait:
    @pytest.mark.parametrize(
        "base_url",
        [
            "https://api.example.test",
            "https://api.example.test/",
            "https://api.example.test:8443/prefix",
            "http://localhost:3000",
            "http://localhost",
            "http://127.0.0.1:41999",
            "http://[::1]:8080",
        ],
    )
    def test_https_or_http_to_this_computer_is_fine(self, base_url: str) -> None:
        Fake([]).client(base_url=base_url)

    @pytest.mark.parametrize(
        "base_url",
        [
            "http://api.example.test",
            "http://localhost.evil.test",
            "http://127.0.0.1.evil.test",
            "http://127.0.0.2",
            "ftp://api.example.test",
            "api.example.test",
            "",
            "https://user:pw@api.example.test",
            "https://user@api.example.test",
            "https://:pw@api.example.test",
            "https://api.example.test/?a=1",
            "https://api.example.test/#x",
            "//api.example.test",
            "http://[::1",
        ],
    )
    def test_anything_else_is_refused_without_repeating_the_address(self, base_url: str) -> None:
        with pytest.raises(TypeError) as caught:
            Fake([]).client(base_url=base_url)
        assert "pw" not in str(caught.value)

    def test_a_wait_or_a_timeout_longer_than_a_day_is_refused(self) -> None:
        for name in ("max_wait_ms", "timeout_ms"):
            with pytest.raises(TypeError):
                Fake([]).client(**{name: 86_400_001})
            with pytest.raises(TypeError):
                Fake([]).client(**{name: 1e300})
        Fake([]).client(max_wait_ms=86_400_000, timeout_ms=86_400_000)

    def test_an_empty_idempotency_key_is_refused_not_replaced(self) -> None:
        fake = Fake([reply({}, 201)])
        with pytest.raises(TypeError):
            fake.client().actions.propose(PROPOSE, idempotency_key="")
        assert fake.seen == []

    def test_a_json_nesting_that_is_too_deep_is_an_unreadable_answer(self) -> None:
        fake = Fake([HttpResponse(201, {}, b"[" * 200_000)])
        with pytest.raises(LevyrailError) as caught:
            fake.client().actions.propose(PROPOSE)
        assert (caught.value.code, caught.value.outcome_unknown, caught.value.idempotency_key) == (
            "invalid_response",
            True,
            "key-1",
        )

    @pytest.mark.parametrize("header", ["\x1c3", "\x854", "\x0c4", "\xa04"])
    def test_retry_after_is_trimmed_of_spaces_and_tabs_only(self, header: str) -> None:
        fake = Fake([limited(header), reply({})])
        with pytest.raises(LevyrailError):
            fake.client(now=lambda: AT).usage.get()
        assert (len(fake.seen), fake.slept) == (1, [])


def test_a_request_does_not_print_the_key() -> None:
    request = HttpRequest("GET", "https://x.test", {"Authorization": f"Bearer {KEY}"}, None, 1.0)
    assert KEY not in repr(request)
