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
  `policy.publish`, `kill_switch.set`) is **never** resent.
- **No answer is an unknown outcome**, with or without a key: after a network error or a timeout of
  a request that changes state, `outcome_unknown` is `True`, because the server may have done it. A
  bare gateway error (a 5xx with no problem body from the API) is the same. If the call carried a
  key, the error hands it back as `idempotency_key`: resend **with that key**
  (`client.actions.propose(body, idempotency_key=e.idempotency_key)`) and the server answers with
  what it already did, never a second action. A call with no key is settled by reading, not by
  repeating it.
  The unknown outcome is that of the **call**: if any attempt got no answer, a later attempt that
  is answered with a problem (a rate limit, a refusal) does not make it known. An answer the SDK
  cannot read (a success that is not JSON, one over 1 MiB) is the same: replay with the key, or
  read.
- It waits exactly `Retry-After` (whole seconds, or an HTTP date); a wait longer than `max_wait_ms`
  (a daily quota asks for hours) is left to you (`e.retry_after_seconds`). A `Retry-After` it cannot
  read ends the retrying: it never retries sooner than the server meant.
- It never follows a redirect (the API does not redirect; a redirect would carry your key and your
  request somewhere you did not name): `LevyrailError` with code `unexpected_redirect`.
- An id is a UUID: `client.actions.get("../x")` raises `TypeError` before anything is sent.
- `client.actions.list_all` stops with `invalid_response` if the server repeats a cursor or sends an
  empty one.
- An answer over 1 MiB is not read (`invalid_response`).

`../../tests/contract/vectors/retry.json` lists every case of that rule, and `retry-after.json` how
the header is read; this SDK and the TypeScript one pass all of them.

## Options

`Client(api_key, base_url=…, max_retries=2, max_wait_ms=10_000, timeout_ms=30_000, transport=…)`:
`max_retries` is a whole number from 0 to 10, the two times are numbers of milliseconds up to one
day (`timeout_ms` at least 1); anything else raises `TypeError`. The API key goes to `base_url` with
every request, so `base_url` must be `https://` (or `http://` to `localhost`, `127.0.0.1` or `::1`,
for a mock) with no user name, query or fragment. `timeout_ms` bounds the whole request after the
connection is made (a body that drips is cut off); the name lookup is not covered.
The default transport is `urllib` and **never follows a redirect** (it would carry the key to
another host); pass your own `transport(request) -> response` to use another HTTP library.
Your own transport must raise `TransportError` for a failure to get an answer (anything else reaches
you as it is, with the call's key lost), must not follow redirects, and must not print the request:
`HttpRequest` hides its headers from `repr`, which hold the key.

## Develop

```sh
python -m venv .venv && . .venv/bin/activate
pip install pytest coverage mypy ruff
ruff check . && mypy && coverage run -m pytest -q && coverage report
```

The contract changed? Run `python sdks/python/tools/generate_schemas.py` from the repository root and
commit `src/levyrail/schemas.py` with it.
