"""The transport against a local fake server: what one request looks like, what comes back, what is
raised (docs/api-spec-v1.md sections 1.6 to 1.8), as packages/sdk-ts/test/transport.test.ts."""

from __future__ import annotations

import calendar
import json
import time
from decimal import Decimal
from typing import Any, BinaryIO

import pytest

from conftest import ID, KEY, Fake, problem, reply
from levyrail import (
    HttpFailure,
    LevyrailError,
    LevyrailNetworkError,
    NetworkFailure,
    ProblemFailure,
)
from levyrail._transport import Call, Failed, Ok, Transport, check_base_url, check_id

GET = Call("GET", "/v1/usage")
CREATE = Call("POST", "/v1/actions", body={"a": 1}, creates=True)
MIB = 1_048_576


def setup(fake: Fake, *replies: Any, **over: Any) -> Transport:
    fake.script(*replies)
    n = iter(range(1, 100))
    args: dict[str, Any] = {"api_key": KEY, "base_url": fake.url + "/"}
    args["new_idempotency_key"] = lambda: f"key-{next(n)}"
    return Transport(**(args | over))


def err(t: Transport, call: Call) -> Any:
    with pytest.raises((LevyrailError, LevyrailNetworkError)) as e:
        t.send(call)
    return e.value


def chunked(*pieces: bytes, status: int = 200) -> Any:
    def write(w: BinaryIO) -> None:
        w.write(f"HTTP/1.1 {status} X\r\nTransfer-Encoding: chunked\r\n\r\n".encode())
        for p in pieces:
            w.write(b"%x\r\n%s\r\n" % (len(p), p))
            w.flush()
        w.write(b"0\r\n\r\n")

    return write


def test_a_request_carries_the_key_as_a_bearer_token_json_in_and_out(fake: Fake) -> None:
    t = setup(fake, reply(201, {"ok": 1}))
    assert t.send(CREATE) == {"ok": 1}
    [s] = fake.seen
    assert (s.method, s.path, s.body) == ("POST", "/v1/actions", b'{"a":1}')
    assert s.headers["Authorization"] == f"Bearer {KEY}"
    assert (s.headers["Accept"], s.headers["Content-Type"]) == ("application/json",) * 2
    assert KEY not in repr(t) and KEY not in repr(t.prepare(CREATE))


def test_an_idempotency_key_on_a_create_only_as_an_rfc_9651_string(fake: Fake) -> None:
    t = setup(fake, *[reply(201, {})] * 4)
    t.send(CREATE)
    t.send(GET)
    t.send(Call("POST", "/v1/actions", body={}, creates=True, idempotency_key='run "7" a\\b'))
    t.send(Call("POST", "/v1/actions", body={}, creates=True, idempotency_key="mine-1"))
    keys = [s.headers.get("Idempotency-Key") for s in fake.seen]
    assert keys == ['"key-1"', None, '"run \\"7\\" a\\\\b"', '"mine-1"']
    assert "Content-Type" not in fake.seen[1].headers
    for bad in ["", "x" * 256, "tab\there", "é"]:
        with pytest.raises(ValueError):
            t.prepare(Call("POST", "/v1/actions", creates=True, idempotency_key=bad))


def test_the_query_is_encoded_and_keeps_only_strings_and_finite_numbers(fake: Fake) -> None:
    t = setup(fake)
    q = {"type": "http.request", "limit": 5, "cursor": "a b&c", "no": None, "x": True}
    assert t.prepare(Call("GET", "/v1/usage", query=q)).url.endswith(
        "/v1/usage?type=http.request&limit=5&cursor=a%20b%26c"
    )
    q2 = {"a": float("nan"), "b": float("inf"), "d": 0, "e": -1, "f": 2.0, "g": 0.5}
    assert t.prepare(Call("GET", "/v1/usage", query=q2)).url.endswith("?d=0&e=-1&f=2&g=0.5")


def test_only_a_uuid_goes_where_the_id_is(fake: Fake) -> None:
    t = setup(fake, reply(), reply())
    t.send(Call("GET", "/v1/actions/{id}", id=ID.upper()))
    t.send(Call("DELETE", "/v1/actions/{id}/x", id=ID))
    assert [(s.method, s.path) for s in fake.seen] == [
        ("GET", f"/v1/actions/{ID.upper()}"),
        ("DELETE", f"/v1/actions/{ID}/x"),
    ]
    for bad in ["..", ".", "", "a/b", "x?y=1", "%2e%2e", " ", ID + "/..", "../" + ID, ID[1:]]:
        with pytest.raises(ValueError):
            check_id(bad)
    with pytest.raises(ValueError):
        t.prepare(Call("GET", "/v1/actions/{id}", id=ID + "\n"))
    for path in ["@evil.test/x", "v1/x", "", "//evil.test/x", ".evil.test"]:
        with pytest.raises(ValueError):
            t.prepare(Call("GET", path))
    assert t.prepare(Call("GET", "/")).url == fake.url + "/"
    assert len(fake.seen) == 2


def test_the_defaults_are_the_production_host_and_a_random_uuid() -> None:
    t = Transport(api_key="k")
    req = t.prepare(CREATE)
    assert req.url == "https://api.levyrail.com/v1/actions"
    assert req.idempotency_key is not None and len(check_id(req.idempotency_key)) == 36


def test_settings_that_are_not_valid_are_refused_without_echoing_a_secret() -> None:
    for api_key in ["", " ", "lr key", "lr\nkey", "lr_test_é"]:
        with pytest.raises(ValueError, match="api_key") as e:
            Transport(api_key=api_key)
        assert api_key.strip() == "" or api_key not in str(e.value)
    for ok in ["https://a.test", "https://a.test/", "https://a.test:8443/p", "http://localhost:3"]:
        assert check_base_url(ok) == ok.rstrip("/")
    for ok in ["http://127.0.0.1:41999", "http://[::1]:8080"]:
        check_base_url(ok)
    bad = ["http://a.test", "http://localhost.evil.test", "http://127.0.0.1.evil.test"]
    bad += ["http://127.0.0.2", "ftp://a.test", "a.test", "", "https://user:pw@a.test"]
    bad += ["https://user@a.test", "https://:pw@a.test", "https://a.test/?a=1", "https://a.test/#"]
    bad += ["//a.test", "https://a.test?", "https://a.test:x", "https://a .test", "https://é.test"]
    for value in bad:
        with pytest.raises(ValueError) as e:
            check_base_url(value)
        assert "pw" not in str(e.value)
    timeouts: list[Any] = [0, 0.5, -1, float("nan"), float("inf"), 86_400_001, True, "5"]
    for timeout_ms in timeouts:
        with pytest.raises(ValueError):
            Transport(api_key="k", timeout_ms=timeout_ms)
    Transport(api_key="k", timeout_ms=86_400_000)


def test_a_2xx_is_the_answer_whatever_it_says_and_only_a_204_is_empty(fake: Fake) -> None:
    pending = {"action_id": ID, "execution": {"status": "UNKNOWN"}, "retryable": True}
    t = setup(fake, reply(200, {"a": 1}), reply(201, {"a": 1}), reply(202, pending), reply(204))
    assert t.send(CREATE) == t.send(CREATE) == {"a": 1}
    assert t.attempt(t.prepare(CREATE)) == Ok(pending)
    assert t.send(CREATE) is None
    fake.script(reply(200, b""), reply(201, b""), reply(202, b""), reply(200, b'{"n": 1.5}'))
    rows = [(e.code, e.status, e.outcome_unknown) for e in [err(t, CREATE) for _ in range(3)]]
    assert rows == [("invalid_response", s, True) for s in (200, 201, 202)]
    assert t.send(GET) == {"n": Decimal("1.5")}  # never a binary float (hard rule 1)
    fake.script(reply(200, b"NaN"))
    assert err(t, GET).code == "invalid_response"


def test_a_problem_is_a_levyrail_error_with_its_code_and_never_the_key(fake: Fake) -> None:
    errors = [{"path": "/payload", "message": "required"}, {"nope": 1}, "x"]
    t = setup(
        fake,
        problem(400, "validation_failed", False, detail="bad", remediation="fix", errors=errors),
    )
    e = err(t, CREATE)
    assert (e.status, e.code, e.retryable, e.title, e.detail, e.remediation, e.attempts) == (
        400,
        "validation_failed",
        False,
        "validation_failed",
        "bad",
        "fix",
        1,
    )
    assert [(f.path, f.message) for f in e.errors] == [("/payload", "required")]
    # an answer of the API itself is a refusal: not an unknown outcome, and the key comes back
    assert (e.outcome_unknown, e.idempotency_key) == (False, "key-1")
    assert "lr_test_" not in repr(e) + str(e) + repr(vars(e))
    bare = (
        400,
        b'{"type":"t","status":400,"code":"validation_failed","retryable":false}',
        {"Content-Type": "application/problem+json; charset=utf-8"},
    )
    fake.script(problem(409, "brand_new_code", False), bare, problem(400, "v", False, errors="x"))
    a = err(t, GET)
    assert (a.code, a.status, a.errors, a.detail) == ("brand_new_code", 409, None, None)
    assert (err(t, GET).title, err(t, GET).errors) == (None, None)


def test_a_problem_keeps_its_scope_limit_and_held(fake: Fake) -> None:
    """The members a problem carries for its code (api-spec 4.6, 4.14); a wrong type is dropped."""
    t = setup(
        fake,
        problem(409, "wallet_limit_exceeded", False, limit="per_day", held="100000000000000000001"),
        problem(409, "wallet_limit_exceeded", False, limit="per_payment"),
        problem(403, "kill_switch_active", False, scope="org"),
        problem(409, "wallet_limit_exceeded", False, limit=1, held=100, scope=["org"]),
        problem(409, "wallet_limit_exceeded", False, limit="per_day", held="1.5"),
        *[
            problem(409, "wallet_limit_exceeded", False, limit="per_day", held=h)
            for h in ("01", "0\n", "1" * 79, "0", "9" * 78)
        ],
    )
    rows = [(e.code, e.scope, e.limit, e.held) for e in [err(t, GET) for _ in range(10)]]
    assert rows == [
        ("wallet_limit_exceeded", None, "per_day", "100000000000000000001"),
        ("wallet_limit_exceeded", None, "per_payment", None),
        ("kill_switch_active", "org", None, None),
        ("wallet_limit_exceeded", None, None, None),
        ("wallet_limit_exceeded", None, "per_day", None),
        # the shape of an atomic amount: no leading zero, no trailing newline, at most 78 digits
        *[("wallet_limit_exceeded", None, "per_day", h) for h in (None, None, None, "0", "9" * 78)],
    ]


def test_an_answer_that_is_not_the_apis_own_is_unknown(fake: Fake) -> None:
    t = setup(
        fake, reply(500, b"<html/>"), reply(200, b"<html/>"), reply(404, b""), reply(400, [1])
    )
    rows = [(e.code, e.status, e.retryable) for e in [err(t, GET) for _ in range(4)]]
    assert [r[:2] for r in rows] == [
        ("unknown", 500),
        ("invalid_response", 200),
        ("unknown", 404),
        ("unknown", 400),
    ]
    assert not any(r[2] for r in rows)
    as_json = reply(504, {"code": "origin_timeout", "retryable": True})
    fake.script(as_json, as_json, reply(409, {"code": "x", "retryable": True}))
    rows = [
        (e.code, e.retryable, e.outcome_unknown) for e in [err(t, c) for c in (CREATE, GET, CREATE)]
    ]
    assert rows == [("unknown", False, True), ("unknown", False, False), ("unknown", False, False)]
    doc = json.dumps({"code": "c", "retryable": False}).encode()
    types = ["Application/Problem+JSON", "application/problem+json;charset=utf-8"]
    types += ["application/problem+jsonp", "text/application/problem+json"]
    fake.script(*[(409, doc, {"Content-Type": v}) for v in types])
    assert [err(t, GET).code for _ in range(4)] == ["c", "c", "unknown", "unknown"]


def test_it_says_which_failure_decide_retry_judges_and_what_retry_after_asked(fake: Fake) -> None:
    now = calendar.timegm((2026, 12, 2, 10, 0, 0))
    limited = problem(429, "rate_limited", True)
    assert isinstance(limited, tuple)
    t = setup(
        fake,
        problem(503, "kill_switch_busy", True),
        reply(503, b"x", **{"Retry-After": "7"}),
        reply(429, b"x", **{"Retry-After": "Wed, 02 Dec 2026 10:00:30 GMT"}),
        reply(503, b"x", **{"Retry-After": "soon"}),
        (429, limited[1], {**limited[2], "Retry-After": "3"}),
        now=lambda: now * 1000,
    )
    failures = [
        r.failure for r in [t.attempt(t.prepare(GET)) for _ in range(5)] if isinstance(r, Failed)
    ]
    assert failures == [
        ProblemFailure(True),
        HttpFailure(503, 7),
        HttpFailure(429, 30),
        HttpFailure(503, None, True),
        ProblemFailure(True, 3),
    ]


def test_no_answer_is_unknown_for_a_change_of_state_and_not_for_a_read(fake: Fake) -> None:
    t = setup(fake, "drop", "drop", "drop")
    r = t.attempt(t.prepare(CREATE))
    assert isinstance(r, Failed) and (r.failure, r.unanswered) == (NetworkFailure(), True)
    e = r.error
    assert isinstance(e, LevyrailNetworkError)
    assert (e.timed_out, e.outcome_unknown, e.attempts, e.idempotency_key) == (
        False,
        True,
        1,
        "key-1",
    )
    read = t.attempt(t.prepare(GET))
    assert isinstance(read, Failed) and (read.unanswered, read.error.outcome_unknown) == (
        False,
        False,
    )
    plain = err(t, Call("POST", "/v1/kill-switch", body={}))
    assert (plain.outcome_unknown, plain.idempotency_key) == (True, None)
    gone = Transport(api_key="k", base_url="http://127.0.0.1:1")
    assert err(gone, GET).timed_out is False


def test_an_attempt_times_out_and_says_so(fake: Fake) -> None:
    t = setup(fake, "hang", timeout_ms=50)
    e = err(t, CREATE)
    assert isinstance(e, LevyrailNetworkError) and (e.timed_out, e.outcome_unknown) == (True, True)

    def slow(w: BinaryIO) -> None:  # the head arrives, the body never does
        w.write(b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n{")
        w.flush()
        time.sleep(0.5)

    fake.script(slow)
    e = err(t, CREATE)
    assert isinstance(e, LevyrailNetworkError) and (e.timed_out, e.outcome_unknown) == (True, True)


def test_a_5xx_on_a_change_of_state_is_unknown_unless_it_says_nothing_was_written(
    fake: Fake,
) -> None:
    def gw(status: int) -> Any:
        return reply(status, b"<html/>")

    t = setup(
        fake,
        gw(502),
        gw(502),
        gw(404),
        problem(500, "internal", False),
        problem(409, "conflict", False),
        problem(502, "cms_unavailable", True),
        problem(503, "kill_switch_busy", True),
        problem(500, "internal", False),
    )
    calls = [CREATE, GET, CREATE, CREATE, CREATE, CREATE, CREATE, GET]
    assert [err(t, c).outcome_unknown for c in calls] == [True, False, False, True] + [False] * 4


def test_an_earlier_attempt_that_got_no_answer_keeps_it_unknown(fake: Fake) -> None:
    t = setup(
        fake,
        problem(409, "c", False),
        reply(404, b"<html/>"),
        reply(302, b"{}", Location="/"),
        reply(200, {}),
    )
    outs = []
    for _ in range(3):
        r = t.attempt(t.prepare(CREATE), attempts=2, earlier_unanswered=True)
        assert isinstance(r, Failed)
        outs.append((r.error.attempts, r.error.outcome_unknown, r.error.idempotency_key))
    assert outs == [(2, True, "key-1"), (2, True, "key-2"), (2, True, "key-3")]
    assert t.attempt(t.prepare(CREATE), attempts=2, earlier_unanswered=True) == Ok({})


def test_an_answer_is_never_read_past_1_mib(fake: Fake) -> None:
    big = b"x" * (MIB + 1)
    filler = json.dumps({"filler": "x" * MIB}).encode()
    t = setup(
        fake,
        reply(200, b"<html>ok</html>"),
        reply(200, b"<html>ok</html>"),
        reply(500, big),
        reply(200, b"{}", **{"Content-Length": "2000000"}),
        reply(200, filler),
        reply(404, big),
    )
    calls = [CREATE, GET, CREATE, GET, CREATE, CREATE]
    rows = [(e.code, e.status, e.outcome_unknown) for e in [err(t, c) for c in calls]]
    assert rows == [
        ("invalid_response", 200, True),
        ("invalid_response", 200, False),
        ("invalid_response", 500, True),
        ("invalid_response", 200, False),
        ("invalid_response", 200, True),
        ("invalid_response", 404, False),
    ]
    exact = json.dumps({"filler": "y" * (MIB - 13)}, separators=(",", ":")).encode()
    assert len(exact) == MIB
    fake.script(reply(200, exact), reply(200, b"{}", **{"Content-Length": str(MIB)}))
    assert len(t.send(GET)["filler"]) == MIB - 13


def test_a_chunked_answer_is_cut_at_the_limit_and_read_by_bytes(fake: Fake) -> None:
    pulled: list[int] = []

    def endless(w: BinaryIO) -> None:
        w.write(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")
        chunk = b"x" * 65_536
        try:
            while sum(pulled) < 64 * MIB:
                w.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
                pulled.append(len(chunk))
        except OSError:
            pass

    t = setup(fake, endless)
    e = err(t, CREATE)
    assert (e.code, e.status, e.outcome_unknown) == ("invalid_response", 200, True)
    time.sleep(0.1)
    assert sum(pulled) < 16 * MIB  # a few chunks past the limit, not the stream
    wide = json.dumps({"f": "é" * 524_288}, ensure_ascii=False).encode()
    body = '{"f":"é"}'.encode()
    cut = body.index(0xC3) + 1  # between the two bytes of é
    fake.script(reply(200, wide), chunked(body[:cut], body[cut:]))
    assert err(t, GET).code == "invalid_response"
    assert t.send(GET) == {"f": "é"}


def test_a_redirect_is_refused_and_never_followed(fake: Fake) -> None:
    for status in [300, 301, 302, 303, 307, 308, 399]:
        t = setup(fake, reply(status, Location="/v1/kill-switch"), reply())
        fake.seen.clear()
        e = err(t, CREATE)
        assert (e.code, e.status, e.retryable, e.outcome_unknown, e.attempts) == (
            "unexpected_redirect",
            status,
            False,
            False,
            1,
        )
        assert len(fake.seen) == 1


def test_deeply_nested_json_is_an_unreadable_answer_not_a_crash(fake: Fake) -> None:
    t = setup(fake, reply(200, b"[" * 200_000), reply(200, b"[" * 200_000))
    e = err(t, CREATE)
    assert (e.code, e.status, e.outcome_unknown, e.idempotency_key) == (
        "invalid_response",
        200,
        True,
        "key-1",
    )
    assert err(t, GET).outcome_unknown is False


def dripping(head: bool) -> Any:
    """One line of the head (or one byte of the body) every 40 ms: quick reads, a slow whole."""

    def write(w: BinaryIO) -> None:
        try:
            w.write(b"HTTP/1.1 200 OK\r\n")
            for i in range(30 if head else 0):
                w.write(b"X-Slow-%d: 1\r\n" % i)
                w.flush()
                time.sleep(0.04)
            w.write(b"Content-Length: 30\r\n\r\n")
            for _ in range(0 if head else 30):
                w.write(b" ")
                w.flush()
                time.sleep(0.04)
        except OSError:
            pass

    return write


@pytest.mark.parametrize("head", [True, False], ids=["head", "body"])
def test_the_time_limit_is_for_the_whole_attempt(fake: Fake, head: bool) -> None:
    t = setup(fake, dripping(head), timeout_ms=100)
    started = time.monotonic()
    e = err(t, CREATE)
    assert time.monotonic() - started < 0.5
    assert isinstance(e, LevyrailNetworkError)
    assert (e.timed_out, e.outcome_unknown, e.idempotency_key) == (True, True, "key-1")


def test_a_delete_changes_state(fake: Fake) -> None:
    t = setup(fake, "drop", reply(502, b"<html/>"))
    delete = Call("DELETE", "/v1/x")
    assert [err(t, delete).outcome_unknown for _ in range(2)] == [True, True]


def test_a_backslash_in_the_base_url_is_refused() -> None:
    for bad in ["https://evil.com\\.api.levyrail.com", "https://api.levyrail.com\\x"]:
        with pytest.raises(ValueError):
            check_base_url(bad)


def test_a_decimal_read_from_an_answer_is_sent_as_its_exact_number(fake: Fake) -> None:
    t = setup(fake)
    body = {"n": Decimal("1.50"), "m": [Decimal("10"), Decimal("1E-7")], "s": "1.5"}
    req = t.prepare(Call("POST", "/v1/x", body=body))
    assert req.body == b'{"n":1.50,"m":[10,1E-7],"s":"1.5"}'
    for bad in [Decimal("NaN"), Decimal("Infinity")]:
        with pytest.raises(ValueError):
            t.prepare(Call("POST", "/v1/x", body={"n": bad}))


# Findings of the independent review of py-2 (opus) at 661547c.


@pytest.mark.parametrize(
    ("base", "host", "port"),
    [
        ("http://[::1]", "::1", 80),
        ("http://[::1]:8080", "::1", 8080),
        ("https://[2001:db8::1]", "2001:db8::1", 443),
        ("https://api.example.com", "api.example.com", 443),
    ],
)
def test_an_ipv6_address_without_a_port_is_not_read_as_host_and_port(
    monkeypatch: pytest.MonkeyPatch, base: str, host: str, port: int
) -> None:
    import http.client

    seen: list[tuple[str, int | None]] = []

    def connect(self: http.client.HTTPConnection) -> None:
        seen.append((self.host, self.port))
        raise ConnectionRefusedError

    monkeypatch.setattr(http.client.HTTPConnection, "connect", connect)
    t = Transport(api_key=KEY, base_url=base)
    assert isinstance(err(t, GET), LevyrailNetworkError)
    assert seen == [(host, port)]


def test_the_time_limit_covers_the_name_lookup_and_the_connect(
    fake: Fake, monkeypatch: pytest.MonkeyPatch
) -> None:
    import socket

    real = socket.getaddrinfo

    def slow(*args: Any, **kwargs: Any) -> Any:
        time.sleep(1.5)
        return real(*args, **kwargs)

    monkeypatch.setattr(socket, "getaddrinfo", slow)
    t = setup(fake, reply(200, {"ok": 1}), timeout_ms=300)
    started = time.monotonic()
    e = err(t, CREATE)
    assert time.monotonic() - started < 1.0
    assert isinstance(e, LevyrailNetworkError)
    assert (e.timed_out, e.outcome_unknown) == (True, True)
    time.sleep(1.5)  # the abandoned connect ends; it must not leave a socket or a request behind
    assert fake.seen == []


@pytest.mark.parametrize(
    "path", ["/v1/é", "/v1/a b", "/v1/a\r\nX: y", "/v1/\x00", "/v1/a#b", "/v1/a?b"]
)
def test_a_path_with_a_character_that_cannot_be_in_one_is_refused_before_anything_is_sent(
    fake: Fake, path: str
) -> None:
    t = setup(fake)
    with pytest.raises(ValueError, match="path"):
        t.prepare(Call("POST", path, creates=True))
    assert fake.seen == []


def test_a_number_in_the_query_is_written_as_javascript_writes_it(fake: Fake) -> None:
    t = setup(fake)
    q = {
        "a": 1e21,
        "b": 1e-7,
        "c": 1.5e300,
        "d": 123456789012345678901.0,
        "e": 0.000001,
        "f": 10**30,
    }
    assert t.prepare(Call("GET", "/v1/usage", query=q)).url.endswith(
        "?a=1e%2B21&b=1e-7&c=1.5e%2B300&d=123456789012345680000&e=0.000001&f=1e%2B30"
    )
    # a number that has no JavaScript twin is left out; the rest are plain
    q2 = {"a": 10**400, "b": 1.5, "c": -2.25, "d": 0.0, "e": -0.0}
    assert t.prepare(Call("GET", "/v1/usage", query=q2)).url.endswith("?b=1.5&c=-2.25&d=0&e=0")


def test_the_tls_context_is_built_once_not_for_every_attempt(
    fake: Fake, monkeypatch: pytest.MonkeyPatch
) -> None:
    import ssl

    calls: list[int] = []
    real = ssl.create_default_context

    def counting(*args: Any, **kwargs: Any) -> Any:
        calls.append(1)
        return real(*args, **kwargs)

    monkeypatch.setattr(ssl, "create_default_context", counting)
    t = Transport(api_key=KEY, base_url=fake.url.replace("http://", "https://"))
    for _ in range(3):  # the fake speaks http: the handshake fails, which is all this needs
        assert isinstance(err(t, GET), LevyrailNetworkError)
    assert len(calls) == 1


# Findings of C4's review of py-2 at df0f46f.


@pytest.mark.parametrize("call", [GET, CREATE], ids=["read", "create"])
def test_an_answer_shorter_than_its_content_length_is_no_answer(fake: Fake, call: Call) -> None:
    def short(w: BinaryIO) -> None:  # Content-Length 5, two bytes, then the connection closes
        w.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 5\r\n\r\n12")
        w.flush()

    t = setup(fake, short)
    e = err(t, call)
    assert isinstance(e, LevyrailNetworkError)
    assert e.outcome_unknown is (call is CREATE)  # the write may have been done (hard rule 5)


def test_a_host_that_cannot_be_a_name_is_refused_when_the_transport_is_made() -> None:
    for bad in [
        "https://a..b",
        "https://" + "a" * 64 + ".test",
        "https://.test",
        "https://a.test:0",
    ]:
        with pytest.raises(ValueError, match="base_url"):
            check_base_url(bad)
    check_base_url("https://" + "a" * 63 + ".test")


def test_an_idempotency_key_that_is_not_a_string_is_a_value_error(fake: Fake) -> None:
    t = setup(fake)
    bad: list[Any] = [123, b"k", object()]
    for key in bad:
        with pytest.raises(ValueError, match="idempotency_key"):
            t.prepare(Call("POST", "/v1/actions", creates=True, idempotency_key=key))


@pytest.mark.parametrize("path", ["/v1/../x", "/v1/./x", "/v1/%2e%2E/x", "/.."])
def test_a_path_with_a_dot_segment_is_refused(fake: Fake, path: str) -> None:
    t = setup(fake)
    with pytest.raises(ValueError, match="path"):
        t.prepare(Call("GET", path))


def test_a_key_that_starts_with_user_is_a_persons_and_is_refused(fake: Fake) -> None:
    # ADR-020 2.1: an agent key's Idempotency-Key must not start with "user:".
    t = setup(fake, *[reply(201, {})] * 3)
    for bad in ["user:", "user:x", "user:0190a7c2-1111-7000-8000-000000000001:k"]:
        with pytest.raises(ValueError):
            t.prepare(Call("POST", "/v1/actions", creates=True, idempotency_key=bad))
    assert fake.seen == []
    for ok in ["User:x", "xuser:x", "user-x"]:
        t.send(Call("POST", "/v1/actions", body={}, creates=True, idempotency_key=ok))
    assert [s.headers.get("Idempotency-Key") for s in fake.seen] == [
        '"User:x"',
        '"xuser:x"',
        '"user-x"',
    ]
