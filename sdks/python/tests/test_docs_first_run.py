"""A stranger's first run from the documents: what the README and the quickstart tell them to paste
works as pasted, against the mock (sdks/python/README.md, docs/integrations/quickstart.md)."""

from __future__ import annotations

import re

import pytest

import test_e2e
from levyrail import Client, LevyrailError
from test_e2e import ROOT, mock_key

mock = test_e2e.mock  # the fixture

README = (ROOT / "sdks/python/README.md").read_text("utf-8")
QUICKSTART = (ROOT / "docs/integrations/quickstart.md").read_text("utf-8")
ID = "11111111-1111-4111-8111-111111111111"


def shell_blocks(page: str) -> list[str]:
    return re.findall(r"```sh\n(.*?)```", page, re.S)


def first_check() -> str:
    return str(re.findall(r"```py\n(.*?)```", README, re.S)[0])


def test_no_shell_line_has_a_bare_placeholder_that_the_shell_reads_as_a_redirect() -> None:
    for block in shell_blocks(README) + shell_blocks(QUICKSTART):
        code = "\n".join(line.split("#")[0] for line in block.splitlines())
        assert not re.search(r"<[a-z ]+>", re.sub(r"'[^']*'", "", code)), block


def test_the_pages_use_one_set_of_names_and_a_base_url_the_sdk_takes() -> None:
    for page in (README, QUICKSTART):
        exports = dict(re.findall(r"^export (\w+)=(\S+)", "\n".join(shell_blocks(page)), re.M))
        names = {n for n in exports if n not in ("ACTION_ID", "SNAPSHOT_HASH", "TOKEN")}
        assert names == {"LEVYRAIL_BASE_URL", "LEVYRAIL_API_KEY", "LEVYRAIL_HUMAN_KEY"}
        assert "/v1" not in exports["LEVYRAIL_BASE_URL"]  # the SDK adds it: /v1/v1 is a 404
        assert "without `/v1`" in page
    calls = re.findall(r'"(\$\w+/[^"]*)"', "\n".join(shell_blocks(QUICKSTART)))
    assert len(calls) >= 5
    assert all(c.startswith("$LEVYRAIL_BASE_URL/v1/") for c in calls), calls


def test_the_first_check_runs_as_the_readme_says(
    mock: str, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    code = first_check()
    with pytest.raises(KeyError):  # the values come from the environment: the page must say so
        monkeypatch.delenv("LEVYRAIL_API_KEY", raising=False)
        exec(compile(code, "README.md", "exec"), {})  # noqa: S102 (our own README)
    before = README.split("```py\n")[0]
    for words in ("LEVYRAIL_API_KEY", "LEVYRAIL_BASE_URL", "local mock", "e.errors"):
        assert words in before, words
    monkeypatch.setenv("LEVYRAIL_API_KEY", mock_key("agent", 7))
    monkeypatch.setenv("LEVYRAIL_BASE_URL", mock)
    filled, count = re.subn(r"<[^<>]+>", ID, code)
    assert count == 2
    exec(compile(filled, "README.md", "exec"), {})  # noqa: S102 (our own README)
    assert capsys.readouterr().out == "done VERIFIED None\n"
    with pytest.raises(LevyrailError) as refused:
        exec(compile(code, "README.md", "exec"), {})  # noqa: S102 (our own README)
    assert refused.value.code == "validation_failed"
    assert refused.value.errors


def test_a_base_url_with_v1_is_a_404(mock: str) -> None:
    with pytest.raises(LevyrailError) as e:
        Client(api_key=mock_key("agent", 7), base_url=f"{mock}/v1").budget.get()
    assert (e.value.code, e.value.status) == ("not_found", 404)
