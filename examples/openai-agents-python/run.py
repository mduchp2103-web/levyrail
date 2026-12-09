from pathlib import Path
import os
import sys

from agents import Agent, Runner, function_tool, set_tracing_disabled

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from python_workflow import client_from_env, finish, proposal_tool  # noqa: E402


def make_tool(client, proposals):
    submit = proposal_tool(client, proposals)

    @function_tool
    def propose_action(summary: str) -> str:
        """Propose the sample task for policy evaluation and possible human review."""
        return submit(summary)

    return propose_action


if __name__ == "__main__":
    set_tracing_disabled(True)
    client = client_from_env()
    proposals = []
    agent = Agent(
        name="Levyrail demo",
        model=os.getenv("OPENAI_MODEL", "gpt-4.1-mini"),
        instructions="Entrust the demo task to propose_action once and return the decision. A person approves if required.",
        tools=[make_tool(client, proposals)],
    )
    Runner.run_sync(agent, "Propose running a local demo task", max_turns=3)
    finish(client, proposals)
