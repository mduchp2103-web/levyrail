"""The scripted model calls the real framework tool; only loopback HTTP is used."""

import asyncio
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest
from levyrail import Client

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "examples"))
from python_workflow import complete  # noqa: E402


@pytest.fixture
def clients(monkeypatch, tmp_path):
    monkeypatch.setenv("CREWAI_DISABLE_TELEMETRY", "true")
    monkeypatch.setenv("OTEL_SDK_DISABLED", "true")
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path))
    expanduser = os.path.expanduser
    monkeypatch.setattr(
        os.path,
        "expanduser",
        lambda path: str(tmp_path) if path == "~/.local/share" else expanduser(path),
    )
    server = subprocess.Popen(
        [str(ROOT / "node_modules/.bin/tsx"), "tests/contract/mock/cli.ts"],
        cwd=ROOT,
        stdout=subprocess.PIPE,
        text=True,
        env=os.environ.copy(),
    )
    try:
        url = server.stdout.readline().strip().removeprefix("listening ")
        assert url.startswith("http://127.0.0.1:")
        agent = server.stdout.readline().strip().removeprefix("agent key ")
        human = server.stdout.readline().strip().removeprefix("human key ")
        yield Client(api_key=agent, base_url=url), Client(api_key=human, base_url=url)
    finally:
        server.terminate()
        server.wait(timeout=10)


@pytest.mark.parametrize("framework", ["openai-agents-python", "crewai-python"])
def test_model_proposes_human_approves_and_receipt_records_result(framework, clients):
    agent, human = clients
    spec = importlib.util.spec_from_file_location(
        "debut_example", ROOT / "examples" / framework / "run.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    proposals = []
    proposal_tool = module.make_tool(agent, proposals)
    if framework == "openai-agents-python":
        from agents.tool_context import ToolContext

        arguments = json.dumps({"summary": "Demo"})
        context = ToolContext(
            context=None,
            tool_name="propose_action",
            tool_call_id="fixture",
            tool_arguments=arguments,
        )
        asyncio.run(proposal_tool.on_invoke_tool(context, arguments))
    else:
        proposal_tool.run(summary="Demo")
    [proposal] = proposals
    action_id = proposal["action_id"]
    assert agent.actions.get(action_id)["status"]["authorization"] == "PENDING"
    human.actions.decide(
        action_id, {"decision": "approve", "snapshot_hash": proposal["snapshot_hash"]}
    )
    receipt = complete(agent, proposal, interval=0)
    assert receipt["execution"]["status"] == "SUCCEEDED"
    assert receipt["evidence_level"] == "self_reported"
