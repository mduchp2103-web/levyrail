# Levyrail Python SDK

Typed calls of the public v1 API ([`docs/api-spec-v1.md`](../../docs/api-spec-v1.md)), with the
retry rule of §1.8. No dependency beyond the standard library; Python 3.10 or later.

```python
from levyrail import Client, LevyrailError, LevyrailNetworkError

client = Client("lr_test_…")  # the key decides the tenant: no call takes an organisation

try:
    action = client.actions.propose(
        {
            "type": "http.request",
            "payload": {
                "method": "POST",
                "url": "https://api.example.com/v1/orders",
                "summary": "x",
            },
            "estimate": {"amount_micros": "250000", "currency": "USD"},  # a string, never a number
            "expires_at": "2026-12-11T10:00:00Z",
        }
    )
    print(action["policy"]["decision"])  # ALLOW, REQUIRE_APPROVAL or DENY
except LevyrailError as e:  # the API answered with a problem
    print(e.code, e.retryable, e.remediation)
except LevyrailNetworkError as e:  # no answer
    print(e.timed_out, e.outcome_unknown)
```

Answers are the API's JSON as dictionaries, and money is always a string of micro-units.

`levyrail.schemas` describes them as `TypedDict`s, generated from `apps/api/openapi.json`
(`python sdks/python/tools/generate_schemas.py`; a test fails when the file is stale). A call
returns a plain `dict`, so narrow it yourself:

```python
from typing import cast
from levyrail.schemas import ActionReceipt

receipt = cast(ActionReceipt, client.actions.receipt(action_id))
```

A member that is not always there is optional, the open sets of the contract (problem `code`,
usage `plan`, check names) are plain `str`, and an answer may carry members a version does not
list yet.

## What it resends, and what it never does

- Any `GET` is resent after a network error, a timeout or a problem with `retryable: true`.
- A `POST` that creates (`actions.propose`, `actions.issue_execution_token`,
  `actions.report_result`) carries an `Idempotency-Key` (made for you, or `idempotency_key=`), the
  **same** on every attempt, so a resend is safe.
- A request that changes state and has no key (`cancel`, `decide`, `resolve_unknown`,
  `policy.publish`, `kill_switch.set`) is **never** resent. If no answer arrived, the error says
  `outcome_unknown=True` and you read the result instead of repeating the call.
- It waits exactly `Retry-After` when the server gave one; a wait longer than `max_wait_ms` (a
  daily quota asks for hours) is left to you (`e.retry_after_seconds`).

`../../tests/contract/vectors/retry.json` lists every case of that rule; this SDK and the
TypeScript one pass all of them.

## Options

`Client(api_key, base_url=…, max_retries=2, max_wait_ms=10_000, timeout_ms=30_000, transport=…)`.
The default transport is `urllib` and **never follows a redirect** (it would carry the key to
another host); pass your own `transport(request) -> response` to use another HTTP library.

## Develop

```sh
python -m venv .venv && . .venv/bin/activate
pip install pytest coverage mypy ruff
ruff check . && mypy && coverage run -m pytest -q && coverage report
```

The contract changed? Run `python sdks/python/tools/generate_schemas.py` from the repository root and
commit `src/levyrail/schemas.py` with it.
