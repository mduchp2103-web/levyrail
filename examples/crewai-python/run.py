from pathlib import Path
import os
import sys

from crewai import Agent, Crew, Task
from crewai.tools import tool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from python_workflow import client_from_env, finish, proposal_tool  # noqa: E402


def make_tool(client, proposals):
    submit = proposal_tool(client, proposals)

    @tool("propose_action")
    def propose_action(summary: str) -> str:
        """Propose the sample task for policy evaluation and possible human review."""
        return submit(summary)

    return propose_action


if __name__ == "__main__":
    client = client_from_env()
    proposals = []
    agent = Agent(
        role="Levyrail demo proposer",
        goal="Propose a local demo task exactly once and tell the operator the decision",
        backstory="You prepare actions for human review when the policy asks for it.",
        tools=[make_tool(client, proposals)],
        llm=os.getenv("OPENAI_MODEL", "gpt-4.1-mini"),
        max_iter=3,
        allow_delegation=False,
    )
    task = Task(
        description="Propose the local demo task once",
        expected_output="The proposal ID and decision",
        agent=agent,
    )
    Crew(agents=[agent], tasks=[task], tracing=False).kickoff()
    finish(client, proposals)
