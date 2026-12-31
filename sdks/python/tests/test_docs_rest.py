"""The rest of a stranger's walk through the README: the output it promises is the output, the
off-line example runs as written, and the names it uses exist."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any

import pytest

import levyrail
import test_e2e
from test_e2e import ROOT, mock_key

mock = test_e2e.mock  # the fixture

README = (ROOT / "sdks/python/README.md").read_text("utf-8")


def run_example(name: str, url: str, n: int, **more: str) -> str:
    env = {
        **os.environ,
        "PYTHONPATH": str(ROOT / "sdks/python/src"),
        "LEVYRAIL_BASE_URL": url,
        "LEVYRAIL_API_KEY": mock_key("agent", n),
        "LEVYRAIL_HUMAN_KEY": mock_key("human", n),
        **more,
    }
    script = str(ROOT / "sdks/python/examples" / name)
    done = subprocess.run(  # noqa: S603 (our own example)
        [sys.executable, script], env=env, capture_output=True, text=True, timeout=60, check=True
    )
    return done.stdout


def test_the_quickstart_prints_what_the_readme_shows(mock: str) -> None:
    [shown] = re.findall(r"```text\n(.*?)```", README, re.S)
    assert run_example("quickstart.py", mock, 21) == shown


def test_the_refund_example_ends_as_the_readme_says(mock: str) -> None:
    assert "LEVYRAIL_MOCK=1 python sdks/python/examples/stripe_refund.py" in README
    # without the switch first: a mock that already holds the refund would answer VERIFIED
    assert "Without `LEVYRAIL_MOCK=1`" in README
    assert "UNKNOWN" in run_example("stripe_refund.py", mock, 22)
    assert "receipt verified VERIFIED" in run_example(
        "stripe_refund.py", mock, 23, LEVYRAIL_MOCK="1"
    )


def test_the_off_line_example_runs_as_written(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    pytest.importorskip("cryptography")
    blocks = re.findall(r"```py\n(.*?)```", README, re.S)
    [code] = [b for b in blocks if "levyrail-receipt-keys.json" in b]
    fixtures = ROOT / "tests/contract/fixtures/signed-receipts"
    cases = json.loads((fixtures / "receipts.json").read_text("utf-8"))["cases"]
    case = next(c for c in cases if c["expected"]["result"] == "valid")
    jwks = json.loads((fixtures / "jws.json").read_text("utf-8"))["jwks"][case["jwks"]]

    class Api(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            keys = self.path == "/.well-known/levyrail-receipt-keys.json"
            body = json.dumps(jwks if keys else case["receipt"]).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: Any) -> None:
            pass

    server = HTTPServer(("127.0.0.1", 0), Api)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        origin = f"http://127.0.0.1:{server.server_port}"
        monkeypatch.setenv("LEVYRAIL_BASE_URL", origin)
        monkeypatch.setenv("LEVYRAIL_API_KEY", mock_key("agent", 24))
        filled = code.replace("<action id>", case["receipt"]["action_id"])
        assert filled != code
        exec(compile(filled, "README.md", "exec"), {})  # noqa: S102 (our own README)
        # the fixture is signed for production: the origin the page passes is really compared
        assert capsys.readouterr().out == "wrong_issuer\n"
        trusted = filled.replace("expected_issuer=origin", "expected_issuer=None")
        exec(compile(trusted, "README.md", "exec"), {})  # noqa: S102 (our own README)
        assert capsys.readouterr().out == "valid\n"
    finally:
        server.shutdown()
        server.server_close()


def test_every_client_call_the_readme_names_exists() -> None:
    client = levyrail.Client(api_key=mock_key("agent", 1))
    names = set(re.findall(r"\bclient\.((?:actions\.)?[a-z_]+)\(", README))
    names |= {n for n in re.findall(r"`(?:client\.)?((?:actions\.)?list_all)`", README)}
    assert names
    for name in names:
        target: Any = client
        for part in name.split("."):
            assert hasattr(target, part), f"client.{name}"
            target = getattr(target, part)
