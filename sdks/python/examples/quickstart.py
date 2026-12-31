"""Propose an action, have a person approve it, run it, report, read the receipt.

Against the mock:  pnpm exec tsx tests/contract/mock/cli.ts   (prints the URL and two keys)
  export LEVYRAIL_BASE_URL='<url>' LEVYRAIL_API_KEY='<agent key>' LEVYRAIL_HUMAN_KEY='<human key>'
  PYTHONPATH=sdks/python/src python3 sdks/python/examples/quickstart.py
(the human key stands for the person who approves; in the product that is the dashboard).
"""

from __future__ import annotations

import os
import sys
from datetime import datetime, timedelta, timezone

from levyrail import Client, LevyrailError, LevyrailNetworkError


def env(name: str) -> str:
    value = os.environ.get(name, "")
    if value == "":
        sys.exit(f"set {name}")
    return value


def no_answer_line(e: LevyrailNetworkError) -> str:
    """Says what to do with a call that got no answer: resend only a call that has a key."""
    head = f"no answer; outcome unknown: {e.outcome_unknown}"
    if e.idempotency_key is None:
        return f"{head}; this call has no key: settle it by reading, never by repeating it"
    return f"{head}; resend with key {e.idempotency_key} and the same body"


def main() -> int:
    base_url = env("LEVYRAIL_BASE_URL")
    agent = Client(api_key=env("LEVYRAIL_API_KEY"), base_url=base_url)  # the key decides the tenant
    human = Client(api_key=env("LEVYRAIL_HUMAN_KEY"), base_url=base_url)
    expires = datetime.now(timezone.utc) + timedelta(days=1)
    try:
        action = agent.actions.propose(
            {
                "type": "http.request",
                "payload": {
                    "method": "POST",
                    "url": "https://api.example.com/v1/orders",
                    "summary": "Create order",
                },
                # a string of micro-units, never a float
                "estimate": {"amount_micros": "250000", "currency": "USD"},
                "expires_at": expires.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
            }
        )
        decision = action["policy"]["decision"]
        print("policy says", decision)
        if decision == "DENY":
            print("denied: nothing to run")
            return 0
        if decision == "REQUIRE_APPROVAL":
            snapshot = action["snapshot_hash"]
            human.actions.decide(
                action["action_id"], {"decision": "approve", "snapshot_hash": snapshot}
            )
        token = agent.actions.issue_execution_token(action["action_id"])
        # ... do the work here, exactly once, with token["execution_token"] ...
        agent.actions.report_result(
            action["action_id"],
            {
                "execution_token": token["execution_token"],
                "outcome": "succeeded",
                "cost": {"state": "unknown"},
            },
        )
        receipt = agent.actions.receipt(action["action_id"])
        print("receipt", receipt["evidence_level"], receipt["verification"]["status"])
    except LevyrailError as e:  # an answer: branch on the code
        print("problem", e.code, e.retryable, "outcome unknown:", e.outcome_unknown, e.remediation)
        return 1
    except LevyrailNetworkError as e:  # no answer
        print(no_answer_line(e))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
