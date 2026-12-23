"""ADR-033 §2.2, the options of ``create_verify_after`` and the runs it opens (tests 8, 12, 15)."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, ClassVar

import pytest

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
    ],
)
def test_a_bad_option_is_refused_when_the_configuration_is_made(option: str, value: Any) -> None:
    with pytest.raises(ValueError, match=r"\w"):
        create_verify_after(**{"api_key": "k", "tools": TOOLS, option: value})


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


def test_the_example_of_the_guide_runs_as_written(monkeypatch: pytest.MonkeyPatch) -> None:
    import re
    from pathlib import Path

    guide = (Path(__file__).resolve().parents[1] / "VERIFY_AFTER.md").read_text("utf-8")
    code = re.findall(r"```python\n(.*?)```", guide, re.S)[0]
    monkeypatch.setenv("LEVYRAIL_API_KEY", "lr_test_x")
    scope: dict[str, Any] = {
        "args": {"parent": {"kind": "page", "id": "p"}, "title": "Launch notes"},
        "create_notion_page": lambda **kw: {"id": "page-1"},
    }
    exec(compile(code, "VERIFY_AFTER.md", "exec"), scope)  # noqa: S102 (our own guide)
    assert "[levyrail] VERIFIED notion.create_page" in scope["reply"]
    assert scope["result"].passed
