"""The guides' Python runs as pasted: every name is defined by the snippet itself, against the mock
(sdks/python/VERIFY_AFTER.md, docs/integrations/function-calling.md)."""

from __future__ import annotations

import re
import sys
from types import SimpleNamespace as Ns
from typing import Any

import pytest

import test_e2e
from test_e2e import ROOT, mock_key

mock = test_e2e.mock  # the fixture

GUIDE = (ROOT / "sdks/python/VERIFY_AFTER.md").read_text("utf-8")
CALLING = (ROOT / "docs/integrations/function-calling.md").read_text("utf-8")
PAGE = "11111111-1111-4111-8111-111111111111"


def blocks(page: str) -> list[str]:
    return re.findall(r"```python\n(.*?)```", page, re.S)


@pytest.fixture(autouse=True)
def variables(mock: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LEVYRAIL_BASE_URL", mock)
    monkeypatch.setenv("LEVYRAIL_API_KEY", mock_key("agent", 31))
    monkeypatch.setenv("MODEL", "a-model")


def test_the_first_guide_example_needs_nothing_it_does_not_define() -> None:
    code = blocks(GUIDE)[0].replace("<uuid>", PAGE).replace("<the id of the new page>", PAGE)
    scope: dict[str, Any] = {}
    exec(compile(code, "VERIFY_AFTER.md", "exec"), scope)  # noqa: S102 (our own guide)
    assert "[levyrail] VERIFIED notion.create_page" in scope["reply"]
    assert scope["result"].passed


def test_the_guide_says_how_to_install_it_and_does_not_contradict_itself() -> None:
    start = GUIDE.split("## Claude Agent SDK")[0]
    assert "pip install ./sdks/python" in start
    assert "not live yet" not in GUIDE


def test_the_anthropic_loop_runs_as_written(monkeypatch: pytest.MonkeyPatch) -> None:
    asked = [
        Ns(content=[Ns(type="tool_use", id="t1", name="check_budget", input={})]),
        Ns(content=[Ns(type="text", text="done")]),
    ]
    seen: list[str] = []

    def create(**kw: Any) -> Any:
        seen.append(kw["model"])
        return asked.pop(0)

    fake = Ns(Anthropic=lambda: Ns(messages=Ns(create=create)))
    monkeypatch.setitem(sys.modules, "anthropic", fake)
    scope: dict[str, Any] = {}
    exec(compile(blocks(CALLING)[0], "function-calling.md", "exec"), scope)  # noqa: S102
    assert seen == ["a-model", "a-model"]
    [result] = scope["messages"][2]["content"]
    assert result["is_error"] is False
    assert "pip install ./sdks/python anthropic" in CALLING


def test_the_openai_turn_runs_as_written(monkeypatch: pytest.MonkeyPatch) -> None:
    call = Ns(id="c1", function=Ns(name="check_budget", arguments="{}"))
    reply = Ns(choices=[Ns(message=Ns(tool_calls=[call]))])
    fake = Ns(chat=Ns(completions=Ns(create=lambda **kw: reply)))
    monkeypatch.setitem(sys.modules, "openai", fake)
    scope: dict[str, Any] = {}
    exec(compile(blocks(CALLING)[1], "function-calling.md", "exec"), scope)  # noqa: S102
    assert scope["messages"][-1]["tool_call_id"] == "c1"
    assert '"code"' not in scope["messages"][-1]["content"]
    assert "pip install openai" in CALLING
