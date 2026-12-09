"""Shared, deterministic Levyrail side of the two Python examples."""

import os
import time
from datetime import datetime, timedelta, timezone

from levyrail import Client


def client_from_env():
    return Client(
        api_key=os.environ["LEVYRAIL_API_KEY"],
        base_url=os.getenv("LEVYRAIL_BASE_URL", "https://api.levyrail.com"),
    )


def proposal_tool(client, proposals):
    def propose(summary: str) -> str:
        if proposals:
            raise ValueError("This example submits one action per run")
        proposal = client.actions.propose(
            {
                "type": "custom.debut_demo",
                "payload": {"summary": summary},
                "estimate": {"amount_micros": "0", "currency": "USD"},
                "expires_at": (
                    datetime.now(timezone.utc) + timedelta(minutes=20)
                ).strftime("%Y-%m-%dT%H:%M:%SZ"),
            }
        )
        proposals.append(proposal)
        return f"Proposed {proposal['action_id']}: {proposal['policy']['decision']}"

    return propose


def complete(client, proposal, *, interval=1.5):
    action_id = proposal["action_id"]
    if proposal["policy"]["decision"] == "DENY":
        raise RuntimeError("The action was denied")
    deadline = time.monotonic() + 180
    while True:
        action = client.actions.get(action_id)
        if action["snapshot_hash"] != proposal["snapshot_hash"]:
            raise RuntimeError("The snapshot changed")
        state = action["status"]["authorization"]
        if state == "AUTHORIZED":
            break
        if state != "PENDING" or time.monotonic() >= deadline:
            raise RuntimeError(f"The action did not become authorized ({state})")
        time.sleep(interval)
    token = client.actions.issue_execution_token(action_id)
    if token["snapshot_hash"] != proposal["snapshot_hash"]:
        raise RuntimeError("The token does not match the proposal")
    # This demo's work is a local no-op. The model never handles the token.
    client.actions.report_result(
        action_id,
        {
            "execution_token": token["execution_token"],
            "outcome": "succeeded",
            "cost": {"state": "unknown"},
        },
    )
    return client.actions.receipt(action_id)


def finish(client, proposals):
    if len(proposals) != 1:
        raise RuntimeError("The model did not propose the demo action")
    proposal = proposals[0]
    url = f"https://app.levyrail.com/actions/{proposal['action_id']}"
    print(f"Review if requested: {url}", flush=True)
    receipt = complete(client, proposal)
    print(f"{receipt['execution']['status']} · {url}")
