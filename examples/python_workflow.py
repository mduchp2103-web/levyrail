"""Shared, deterministic Levyrail side of the two Python examples."""

import os
import time
from datetime import datetime, timedelta, timezone

from levyrail import Client

PRODUCTION = "https://api.levyrail.com"
#: How long `complete` waits for a person to approve.
APPROVAL_WAIT_SECONDS = 180


class Interrupted(Exception):
    """Ctrl+C, with what is known about the action at that moment."""

    def __init__(self, authorized):
        super().__init__("interrupted")
        self.authorized = authorized


def client_from_env():
    return Client(
        api_key=os.environ["LEVYRAIL_API_KEY"],
        base_url=os.getenv("LEVYRAIL_BASE_URL", PRODUCTION),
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
    deadline = time.monotonic() + APPROVAL_WAIT_SECONDS
    try:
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
    except KeyboardInterrupt:
        raise Interrupted(authorized=False) from None
    try:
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
    except KeyboardInterrupt:
        # the token may be issued and the result may or may not have reached the API
        raise Interrupted(authorized=True) from None
    return client.actions.receipt(action_id)


def wait_hint(base_url, action_id, snapshot_hash):
    """What to tell a person while the action may wait for approval.

    The dashboard link exists only for the real API: on any other base URL (the contract mock, a
    local server) it would point at a page that does not know the action, so the lines show the
    approval call instead. The human key is never printed: the call names the variable that holds it.
    """
    minutes = APPROVAL_WAIT_SECONDS // 60
    wait = (
        "If the policy asks for approval, keep this window open: the script waits "
        f"{minutes} minutes for it, then stops."
    )
    if base_url.rstrip("/") == PRODUCTION:
        return f"Approve it in the dashboard: https://app.levyrail.com/actions/{action_id}\n{wait}"
    return (
        "This is not the real API, so there is no dashboard link. Approve it from a second "
        "terminal, with a human key in LEVYRAIL_HUMAN_KEY:\n"
        f"curl -sS -X POST {base_url.rstrip('/')}/v1/approvals/{action_id}/decision "
        '-H "Authorization: Bearer $LEVYRAIL_HUMAN_KEY" -H "Content-Type: application/json" '
        f"""-d '{{"decision":"approve","snapshot_hash":"{snapshot_hash}"}}'\n{wait}"""
    )


def finish(client, proposals):
    if len(proposals) != 1:
        raise RuntimeError("The model did not propose the demo action")
    proposal = proposals[0]
    base_url = os.getenv("LEVYRAIL_BASE_URL", PRODUCTION)
    # only a policy that asks for approval makes a person wait: ALLOW asks nobody, DENY stops below
    if proposal["policy"]["decision"] == "REQUIRE_APPROVAL":
        print(wait_hint(base_url, proposal["action_id"], proposal["snapshot_hash"]), flush=True)
    try:
        receipt = complete(client, proposal)
    except Interrupted as stopped:
        # Ctrl+C is a person's answer, not a crash: say only what is known about the action
        action_id = proposal["action_id"]
        if stopped.authorized:
            print(
                f"\nStopped after action {action_id} was authorized. Whether its result reached "
                "the API is not known: check the action's state before running this again.",
                flush=True,
            )
        else:
            print(
                f"\nStopped. The action {action_id} stays pending: nothing was executed, "
                "and it can still be approved or denied.",
                flush=True,
            )
        raise SystemExit(130) from None
    where = (
        f"https://app.levyrail.com/actions/{proposal['action_id']}"
        if base_url.rstrip("/") == PRODUCTION
        else f"action {proposal['action_id']}"
    )
    print(f"{receipt['execution']['status']} · {where}")
