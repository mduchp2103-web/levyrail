"""A connector action: refund a Stripe payment, then read what Levyrail verified.

Against the mock:  pnpm exec tsx tests/contract/mock/cli.ts   (prints the URL and two keys)
  export LEVYRAIL_BASE_URL='<url>' LEVYRAIL_API_KEY='<agent key>' LEVYRAIL_HUMAN_KEY='<human key>'
  LEVYRAIL_MOCK=1 PYTHONPATH=sdks/python/src python3 sdks/python/examples/stripe_refund.py
Your agent makes the Stripe call itself, with its own key. Levyrail never does it; after your
report it READS the refund with your read-only key and the receipt says whether it saw it.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.request
from datetime import datetime, timedelta, timezone

from levyrail import Client, LevyrailError, LevyrailNetworkError


def env(name: str) -> str:
    value = os.environ.get(name, "")
    if value == "":
        sys.exit(f"set {name}")
    return value


def seed_the_mock(base_url: str, refund_id: str, issued_at: str) -> None:
    """Only the mock needs this: it plays the verifier, so tell it which refunds "Stripe" holds.
    Stripe stamps whole seconds and a refund made in the token's own second is not counted, so the
    refund is stamped a second after the token here (a real refund made in the token's own second
    would end unknown, same_second_as_token)."""
    created = int(datetime.fromisoformat(issued_at.replace("Z", "+00:00")).timestamp()) + 1
    refund = {
        "id": refund_id,
        "payment_intent": "pi_3Abc",
        "amount": "5000",  # minor units: cents
        "currency": "usd",
        "status": "succeeded",
        "created": created,
    }
    request = urllib.request.Request(  # noqa: S310 (the mock's own URL)
        f"{base_url}/__mock/stripe-refunds",
        data=json.dumps([refund]).encode(),
        headers={"content-type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request) as answer:  # noqa: S310
        if answer.status != 204:
            sys.exit(f"the mock refused the refunds: {answer.status}")


def main() -> int:
    base_url = env("LEVYRAIL_BASE_URL")
    agent = Client(api_key=env("LEVYRAIL_API_KEY"), base_url=base_url)  # the key decides the tenant
    human = Client(api_key=env("LEVYRAIL_HUMAN_KEY"), base_url=base_url)
    expires = datetime.now(timezone.utc) + timedelta(days=1)
    try:
        action = agent.actions.propose(
            {
                "type": "stripe.refund",
                "payload": {
                    "payment_intent": "pi_3Abc",
                    # 50.00 USD: a whole minor unit, as a string of micro-units
                    "amount": {"amount_micros": "50000000", "currency": "USD"},
                    "reason": "requested_by_customer",
                },
                # a refund is your customer's money, not a cost Levyrail meters: a declared 0
                "estimate": {"amount_micros": "0", "currency": "USD"},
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

        # ... call Stripe here, exactly once, with your own key; keep the refund id it returns ...
        refund_id = "re_1"
        if os.environ.get("LEVYRAIL_MOCK") == "1":
            issued = agent.actions.receipt(action["action_id"])["execution"]["token"]
            if issued is None:
                sys.exit("the receipt shows no token")
            seed_the_mock(base_url, refund_id, issued["issued_at"])

        agent.actions.report_result(
            action["action_id"],
            {
                "execution_token": token["execution_token"],
                "outcome": "succeeded",
                "external_action_id": refund_id,  # the refund id Stripe gave you: it is read back
                "cost": {"state": "unknown"},
            },
        )
        receipt = agent.actions.receipt(action["action_id"])
        print("receipt", receipt["evidence_level"], receipt["verification"]["status"])
        # verified: the read matched. self_reported: it did not conclude (unknown) or it disagreed
        # (FAILED, see `failed`). Never treat the agent's own report as proof.
        for r in receipt["verification"]["results"]:
            if r["check"] == "connector_read":
                evidence = r["evidence"]
                if evidence is None:  # the content of the action was erased: the verdict stays
                    print("read", r["result"], "(content erased: no evidence)")
                    continue
                why = evidence.get("failed") or evidence.get("error")
                print("read", r["result"], evidence.get("object_id"), why)
    except LevyrailError as e:  # an answer: branch on the code
        print("problem", e.code, e.retryable, "outcome unknown:", e.outcome_unknown, e.remediation)
        return 1
    except LevyrailNetworkError as e:  # no answer
        print(f"no answer; outcome unknown: {e.outcome_unknown}; read, do not repeat")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
