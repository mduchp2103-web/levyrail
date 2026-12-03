"""What the README and the e2e set-up promise, checked without the mock."""

from __future__ import annotations

import re
import sys
from pathlib import Path

import pytest

from test_e2e import start_mock


def test_the_readme_example_runs_as_written(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    readme = (Path(__file__).resolve().parents[1] / "README.md").read_text("utf-8")
    [code] = re.findall(r"```python\n(.*?)```", readme, re.S)
    monkeypatch.setenv("LEVYRAIL_API_KEY", "lr_test_x")
    monkeypatch.setenv("LEVYRAIL_BASE_URL", "http://127.0.0.1:1")  # nothing listens: no answer
    exec(compile(code, "README.md", "exec"), {})  # noqa: S102 (our own README)
    assert "True" in capsys.readouterr().out  # the network error says the outcome is unknown


def test_a_mock_that_does_not_start_says_why() -> None:
    script = "import sys; sys.stderr.write('Cannot find module tsx'); sys.exit(1)"
    with pytest.raises(RuntimeError, match="Cannot find module tsx"):
        start_mock([sys.executable, "-c", script])


def test_the_two_error_classes_share_no_base_class_but_exception() -> None:
    from levyrail import LevyrailError, LevyrailNetworkError

    assert LevyrailError.__mro__[1:] == (Exception, BaseException, object)
    assert LevyrailNetworkError.__mro__[1:] == (Exception, BaseException, object)
    assert not issubclass(LevyrailError, LevyrailNetworkError)
    assert not issubclass(LevyrailNetworkError, LevyrailError)
