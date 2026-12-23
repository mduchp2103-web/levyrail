"""ADR-033 §2.2, the options of ``create_verify_after`` and the runs it opens (tests 8, 12, 15)."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, ClassVar

import pytest

from levyrail.errors import LevyrailNetworkError
from levyrail.verify_after import Tool, VerifyAfter, create_verify_after
from levyrail.verify_after import _core as core

TOOLS = {"create_page": Tool(type="notion.create_page", expected=lambda a: {"title": a["title"]})}


class Port:
    def __init__(self, key: str) -> None:
        self.key = key
        self.seen: list[tuple[dict[str, Any], str]] = []

    def create(self, body: Mapping[str, Any], *, idempotency_key: str) -> Mapping[str, Any]:
        self.seen.append((dict(body), idempotency_key))
        return {"verification_id": "00000000-0000-4000-8000-000000000001", "verdict": "VERIFIED"}

    def get(self, verification_id: str) -> Mapping[str, Any]:
        raise AssertionError(verification_id)


class FakeClient:
    made: ClassVar[list[FakeClient]] = []

    def __init__(self, *, api_key: str, base_url: str = "x") -> None:
        self.api_key = api_key
        self.verifications = Port(api_key)
        FakeClient.made.append(self)


@pytest.fixture(autouse=True)
def fake_client(monkeypatch: pytest.MonkeyPatch) -> None:
    FakeClient.made = []
    monkeypatch.setattr(core, "Client", FakeClient)


def test_the_defaults_are_required_one_closed_and_two_rounds() -> None:
    run = create_verify_after(api_key="k", tools=TOOLS).run(run_id="thread-1")
    assert run.run_id == "thread-1"
    # a run with no call has no verified write: required, minVerified 1
    result = run.gate()
    assert not result.passed and result.mode == "required" and result.must_continue
    run.gate()
    assert run.gate().exhausted  # two rounds, then the error


@pytest.mark.parametrize(
    ("option", "value"),
    [
        ("gate", "sometimes"),
        ("unmapped", "deny"),
        ("on_no_verdict", "maybe"),
        ("source", "carrier_pigeon"),
        ("min_verified", -1),
        ("min_verified", True),
        ("min_verified", 1.5),
        ("max_gate_rounds", 11),
        ("read_only", "search"),
        ("api_key", ""),
        ("api_key", 5),
        ("tools", {"x": object()}),
        ("tools", ["create_page"]),
        ("tools", {}),
        ("wait_ms", float("nan")),
        ("wait_ms", "5"),
        ("wait_ms", 20_000),
        ("since_margin_ms", True),
        ("since_margin_ms", -5),
        ("base_url", "http://evil.example"),
        ("base_url", "https://u:p@x"),
        ("base_url", 5),
        ("api_key", "has space"),
        ("api_key", " k"),
        ("now", 0),
        ("now", "now"),
        ("verifications", "a string"),
        ("verifications", object()),
        ("read_only", [1, None]),
    ],
)
def test_a_bad_option_is_refused_when_the_configuration_is_made(option: str, value: Any) -> None:
    with pytest.raises(ValueError, match=option):
        create_verify_after(**{"api_key": "k", "tools": TOOLS, option: value})


def _tool(**kw: Any) -> Tool:
    return Tool(**{"type": "notion.create_page", "expected": lambda a: {}, **kw})


@pytest.mark.parametrize(
    "kw",
    [
        {"allow_repeat": "false"},  # truthy: it would turn the repeat guard off
        {"allow_repeat": 1},
        {"object_id": "id"},
        {"account": "acct"},
        {"type": 5},
        {"type": "  "},
        {"expected": {"title": 1}},
    ],
)
def test_a_tool_that_would_misbehave_later_is_refused_now(kw: dict[str, Any]) -> None:
    with pytest.raises(ValueError, match="tool t"):
        create_verify_after(api_key="k", tools={"t": _tool(**kw)})


def test_a_port_with_only_one_route_is_refused_and_a_port_takes_no_key() -> None:
    class Half:
        def create(self, body: Any, *, idempotency_key: str) -> Any: ...

    with pytest.raises(ValueError, match="verifications"):
        create_verify_after(verifications=Half(), tools=TOOLS)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="already built"):
        create_verify_after(verifications=Port("p"), api_key="k", tools=TOOLS)
    with pytest.raises(ValueError, match="already built"):
        create_verify_after(verifications=Port("p"), base_url="http://localhost:9", tools=TOOLS)


def test_a_misspelt_option_is_an_error_not_a_default() -> None:
    with pytest.raises(TypeError, match="gaet"):
        create_verify_after(api_key="k", tools=TOOLS, gaet="off")  # type: ignore[call-arg]


def test_a_tool_without_a_type_is_refused_and_so_is_no_key_at_all() -> None:
    with pytest.raises(ValueError, match="type and expected"):
        create_verify_after(api_key="k", tools={"t": Tool(type="", expected=lambda a: {})})
    with pytest.raises(ValueError, match="api_key"):
        create_verify_after(tools=TOOLS)


def test_a_run_option_that_is_not_a_number_is_refused_when_the_run_opens() -> None:
    with pytest.raises(ValueError, match="wait_ms"):
        create_verify_after(api_key="k", tools=TOOLS, wait_ms=20_000).run()
    with pytest.raises(ValueError, match="since_margin_ms"):
        create_verify_after(api_key="k", tools=TOOLS, since_margin_ms=-5).run()


def test_12_two_runs_with_two_keys_get_two_clients_and_share_nothing() -> None:
    verify = create_verify_after(api_key="key-A", tools=TOOLS, source="langchain")
    a = verify.run(run_id="a")
    b = verify.run(run_id="b", api_key="key-B")  # a multi-tenant host: the key per run
    assert [c.api_key for c in FakeClient.made] == ["key-A", "key-B"]
    for run, title in ((a, "one"), (b, "two")):
        call = run.start("create_page", {"title": title})
        assert call is not None and not hasattr(call, "kind")
        run.after(call, {})
    pa, pb = (c.verifications for c in FakeClient.made)
    assert pa.seen[0][0]["expected"] == {"title": "one"}
    assert pb.seen[0][0]["expected"] == {"title": "two"}
    assert pa.seen[0][0]["external"]["source"] == "langchain"
    assert pa.seen[0][1] != pb.seen[0][1]
    assert len(a.calls) == 1 and len(b.calls) == 1


def test_a_port_and_a_function_of_the_key_are_both_accepted() -> None:
    port = Port("p")
    fixed = create_verify_after(verifications=port, tools=TOOLS)
    run = fixed.run()
    call = run.before("create_page", {"title": "t"})
    assert call is not None
    run.after(call, {})
    assert len(port.seen) == 1
    with pytest.raises(ValueError, match="per run needs"):
        fixed.run(api_key="other")
    ports: list[Port] = []

    def make_port(key: str) -> Port:
        ports.append(Port(key))
        return ports[-1]

    many = create_verify_after(verifications=make_port, tools=TOOLS)
    many.run(api_key="k1")
    many.run(api_key="k2")
    assert [p.key for p in ports] == ["k1", "k2"]
    with pytest.raises(ValueError, match="no api_key"):
        many.run()


def test_a_client_without_verifications_says_so(monkeypatch: pytest.MonkeyPatch) -> None:
    class Old:
        def __init__(self, **kw: Any) -> None:
            pass

    monkeypatch.setattr(core, "Client", Old)
    with pytest.raises(TypeError, match="no verifications client"):
        create_verify_after(api_key="k", tools=TOOLS).run()


def test_the_repr_never_shows_the_key() -> None:
    verify = VerifyAfter(api_key="CANARY-KEY", tools=TOOLS)
    assert "CANARY" not in repr(verify) and "CANARY" not in repr(verify.run())


def test_the_base_url_goes_to_the_client(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[str] = []

    class Spy(FakeClient):
        def __init__(self, *, api_key: str, base_url: str = "default") -> None:
            seen.append(base_url)
            super().__init__(api_key=api_key, base_url=base_url)

    monkeypatch.setattr(core, "Client", Spy)
    create_verify_after(api_key="k", tools=TOOLS, base_url="http://localhost:9").run()
    create_verify_after(api_key="k", tools=TOOLS).run()
    assert seen == ["http://localhost:9", "default"]


def _guide_example() -> str:
    import re
    from pathlib import Path

    guide = (Path(__file__).resolve().parents[1] / "VERIFY_AFTER.md").read_text("utf-8")
    return str(re.findall(r"```python\n(.*?)```", guide, re.S)[0])


def _run_guide(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    monkeypatch.setenv("LEVYRAIL_API_KEY", "lr_test_x")
    scope: dict[str, Any] = {
        "args": {"parent": {"kind": "page", "id": "p"}, "title": "Launch notes"},
        "create_notion_page": lambda **kw: {"id": "page-1"},
    }
    exec(compile(_guide_example(), "VERIFY_AFTER.md", "exec"), scope)  # noqa: S102 (our guide)
    return scope


def test_the_example_of_the_guide_runs_as_written(monkeypatch: pytest.MonkeyPatch) -> None:
    scope = _run_guide(monkeypatch)
    assert "[levyrail] VERIFIED notion.create_page" in scope["reply"]
    assert scope["result"].passed


def test_the_example_of_the_guide_never_ends_with_an_unverified_done(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from levyrail.verify_after import LevyrailGateError

    class Missing(Port):
        def create(self, body: Mapping[str, Any], *, idempotency_key: str) -> Mapping[str, Any]:
            return {
                "verification_id": "00000000-0000-4000-8000-000000000001",
                "state": "done",
                "verdict": "NOT_FOUND",
                "code": "page_not_found",
            }

    class MissingClient(FakeClient):
        def __init__(self, *, api_key: str, base_url: str = "x") -> None:
            super().__init__(api_key=api_key, base_url=base_url)
            self.verifications = Missing(api_key)

    monkeypatch.setattr(core, "Client", MissingClient)
    with pytest.raises(LevyrailGateError, match=r"create_notion_page: NOT_FOUND"):
        _run_guide(monkeypatch)


# --- rule 2: a run never falls back to the configured key ---


def test_a_per_run_key_that_is_missing_is_refused_not_replaced_by_the_default() -> None:
    verify = create_verify_after(api_key="default-org-key", tools=TOOLS)
    keys: dict[str, str] = {"org-a": "key-a"}
    with pytest.raises(ValueError, match="api_key"):
        verify.run(api_key=keys.get("org-unknown"))
    assert FakeClient.made == []  # no client was made with the default key
    for bad in ("", " ", 5):
        with pytest.raises(ValueError, match="api_key"):
            verify.run(api_key=bad)  # type: ignore[arg-type]


def test_a_per_run_key_that_is_bad_never_reaches_the_callers_function() -> None:
    seen: list[str] = []

    def make_port(key: str) -> Port:
        seen.append(key)
        return Port(key)

    many = create_verify_after(verifications=make_port, tools=TOOLS)
    for bad in (None, "", 5):
        with pytest.raises(ValueError, match="api_key"):
            many.run(api_key=bad)  # type: ignore[arg-type]
    assert seen == []


# --- every option reaches the run, seen in what the run does ---

NOW = 1_766_480_000_123.0


def _tools_with_account() -> dict[str, Tool]:
    return {
        "create_page": Tool(
            type="notion.create_page",
            expected=lambda a: {"title": a["title"]},
            account=lambda ctx: ctx["acct"],
        )
    }


def test_the_defaults_reach_the_body_and_the_gate_fails_closed() -> None:
    port = Port("p")
    run = create_verify_after(verifications=port, tools=TOOLS, now=lambda: NOW).run()
    assert run.start("other_tool", {}) is None  # unmapped="allow": it runs, unverified
    call = run.start("create_page", {"title": "t"})
    assert call is not None and not hasattr(call, "kind")
    run.after(call, {})
    body = port.seen[0][0]
    assert body["since"] == "2025-12-23T08:52:20.123Z"  # NOW - 60 s
    assert body["wait"] == "sync" and body["external"]["source"] == "sdk_python"
    assert body["tier"] == "lite" and "account" not in body
    # the default is closed: a Levyrail that cannot answer does not pass the gate
    down = LevyrailNetworkError(timed_out=True, outcome_unknown=True, attempts=3)

    class Down(Port):
        def create(self, body: Mapping[str, Any], *, idempotency_key: str) -> Mapping[str, Any]:
            raise down

    broken = create_verify_after(verifications=Down("d"), tools=TOOLS, min_verified=0).run()
    c = broken.start("create_page", {"title": "t"})
    assert c is not None and not hasattr(c, "kind")
    broken.after(c, {})
    assert not broken.gate().passed


def test_every_option_reaches_the_run() -> None:
    port = Port("p")
    verify = create_verify_after(
        verifications=port,
        tools=_tools_with_account(),
        source="n8n",
        unmapped="block",
        read_only=["list_pages"],
        gate="report",
        min_verified=0,
        on_no_verdict="open",
        max_gate_rounds=1,
        since_margin_ms=5_000,
        wait_ms=0,
        now=lambda: NOW,
    )
    run = verify.run(context={"acct": "acct-1"})
    assert run.start("list_pages", {}) is None  # read_only: not refused, not verified
    assert getattr(run.start("other_tool", {}), "kind", None) == "blocked"  # unmapped="block"
    call = run.start("create_page", {"title": "t"})
    assert call is not None and not hasattr(call, "kind")
    run.after(call, {})
    body = port.seen[0][0]
    assert body["external"]["source"] == "n8n" and body["wait"] == "async"
    assert body["account"] == "acct-1"  # the run's context, not an argument
    assert body["since"] == "2025-12-23T08:53:15.123Z"  # NOW - 5 s, the injected clock
    assert run.gate().mode == "report"


def test_the_gate_options_reach_the_run() -> None:
    class Gone(Port):
        def create(self, body: Mapping[str, Any], *, idempotency_key: str) -> Mapping[str, Any]:
            self.seen.append((dict(body), idempotency_key))
            return {
                "verification_id": "00000000-0000-4000-8000-000000000001",
                "state": "done",
                "verdict": "NOT_FOUND",
                "code": "page_not_found",
            }

    def result_of(**kw: Any) -> list[Any]:
        run = create_verify_after(verifications=Gone("g"), tools=TOOLS, **kw).run()
        c = run.start("create_page", {"title": "t"})
        assert c is not None and not hasattr(c, "kind")
        run.after(c, {})
        return [run.gate(), run.gate(), run.gate()]

    first, second, _third = result_of(max_gate_rounds=1)
    assert first.must_continue and second.exhausted  # one round, then the error
    assert [r.mode for r in result_of(gate="report")] == ["report"] * 3
    assert not any(r.must_continue for r in result_of(gate="report"))
    off = result_of(gate="off")
    assert all(r.passed and r.mode == "off" for r in off)
    assert result_of(min_verified=0, on_no_verdict="open")[0].passed is False  # a verdict fails


def test_open_and_min_verified_reach_the_run() -> None:
    down = LevyrailNetworkError(timed_out=True, outcome_unknown=True, attempts=3)

    class Down(Port):
        def create(self, body: Mapping[str, Any], *, idempotency_key: str) -> Mapping[str, Any]:
            raise down

    def passes(**kw: Any) -> bool:
        run = create_verify_after(verifications=Down("d"), tools=TOOLS, **kw).run()
        c = run.start("create_page", {"title": "t"})
        assert c is not None and not hasattr(c, "kind")
        run.after(c, {})
        return run.gate().passed

    assert passes(on_no_verdict="open", min_verified=0)
    assert not passes(on_no_verdict="open", min_verified=1)  # nothing verified
    assert not passes(on_no_verdict="closed", min_verified=0)


@pytest.mark.parametrize(
    ("option", "value"),
    [
        ("min_verified", -1),
        ("min_verified", True),
        ("min_verified", 1.5),
        ("min_verified", "1"),
        ("max_gate_rounds", 11),
        ("max_gate_rounds", False),
        ("max_gate_rounds", None),
    ],
)
def test_a_run_made_directly_checks_the_rounds_and_the_minimum(option: str, value: Any) -> None:
    from levyrail.verify_after import Run

    kw: dict[str, Any] = {option: value}
    with pytest.raises(ValueError, match=option):
        Run(
            port=Port("p"),
            tools=TOOLS,
            run_id="r",
            context={},
            source="sdk_python",
            unmapped="allow",
            read_only=frozenset(),
            since_margin_ms=60_000,
            wait_ms=10_000,
            now=lambda: NOW,
            **kw,
        )


# --- an adapter claims its own external.source (ADR-033 §2.3) ---


def _sent_source(run: Any, port: Port) -> str:
    call = run.start("create_page", {"title": "t"})
    assert call is not None and not hasattr(call, "kind")
    run.after(call, {})
    return str(port.seen[-1][0]["external"]["source"])


def test_an_adapter_sends_its_own_source_and_the_run_reports_it() -> None:
    port = Port("p")
    run = create_verify_after(verifications=port, tools=TOOLS, now=lambda: NOW).run()
    assert run.source == "sdk_python"
    run.adopt_source("langchain")
    assert run.source == "langchain" and _sent_source(run, port) == "langchain"


def test_a_source_chosen_on_the_factory_is_kept() -> None:
    port = Port("p")
    run = create_verify_after(verifications=port, tools=TOOLS, source="n8n", now=lambda: NOW).run()
    run.adopt_source("langchain")
    assert run.source == "n8n" and _sent_source(run, port) == "n8n"


def test_a_run_never_reports_two_sources() -> None:
    port = Port("p")
    run = create_verify_after(verifications=port, tools=TOOLS, now=lambda: NOW).run()
    assert _sent_source(run, port) == "sdk_python"
    run.adopt_source("langchain")  # a call was recorded already: too late, nothing changes
    assert run.source == "sdk_python" and _sent_source(run, port) == "sdk_python"


@pytest.mark.parametrize("bad", ["", None, 5, b"x", "langchian", "LangChain", "sdk python"])
def test_an_adapter_source_must_be_one_of_the_sources_of_adr_032(bad: Any) -> None:
    run = create_verify_after(verifications=Port("p"), tools=TOOLS).run()
    with pytest.raises(ValueError, match="source"):
        run.adopt_source(bad)


# --- the real Client (ADR-032 contract, #1862) ---


def test_the_real_client_gives_a_port_with_both_routes(monkeypatch: pytest.MonkeyPatch) -> None:
    import levyrail

    monkeypatch.setattr(core, "Client", levyrail.Client)  # the autouse fake is for the others
    port = core._port_of("lr_test_x", None)
    assert callable(port.create) and callable(port.get)
    verify = create_verify_after(api_key="lr_test_x", tools=TOOLS)
    assert verify.run(run_id="r1").run_id == "r1"  # a run opens without any network call
