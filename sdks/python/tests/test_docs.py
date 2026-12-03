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


def test_the_readme_has_no_date_that_will_be_in_the_past() -> None:
    readme = (Path(__file__).resolve().parents[1] / "README.md").read_text("utf-8")
    [code] = re.findall(r"```python\n(.*?)```", readme, re.S)
    assert not re.search(r"\b20\d\d-\d\d-\d\d", code), "build expires_at from now (spec 4.1)"


def test_a_failing_mock_start_fails_the_test_even_outside_ci(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_e2e import mock_or_fail

    monkeypatch.delenv("CI", raising=False)
    script = "import sys; sys.stderr.write('tsx broke'); sys.exit(1)"
    with pytest.raises(pytest.fail.Exception, match="tsx broke"):
        mock_or_fail([sys.executable, "-c", script])


def test_the_quickstart_hints_a_resend_only_for_a_call_that_has_a_key() -> None:
    from levyrail import LevyrailNetworkError

    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "examples"))
    from quickstart import no_answer_line

    keyed = LevyrailNetworkError(
        timed_out=True, outcome_unknown=True, attempts=1, idempotency_key="k1"
    )
    keyless = LevyrailNetworkError(timed_out=True, outcome_unknown=True, attempts=1)
    assert "resend with key k1" in no_answer_line(keyed)
    assert "resend" not in no_answer_line(keyless)
    assert "read" in no_answer_line(keyless)
