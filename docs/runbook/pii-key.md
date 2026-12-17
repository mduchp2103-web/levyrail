# Runbook: the vault key `LEVYRAIL_PII_KEK` (ADR-028 §2.5)

For the maintainer. The vault keeps small values that must not sit in a table in clear. Today that is the signing secret of a
webhook endpoint: the API seals it when a person creates the endpoint, and the worker opens it to sign each delivery. One key,
`LEVYRAIL_PII_KEK`, opens every vault value, so treat it like the receipt signing key: a secret, typed by hand, never in git,
chat, an issue or a log.

## What is configured

| Where                      | Name               | Value                                   |
| -------------------------- | ------------------ | --------------------------------------- |
| `levyrail-api`, per env    | `LEVYRAIL_PII_KEK` | 32 random bytes in base64, one line     |
| `levyrail-worker`, per env | `LEVYRAIL_PII_KEK` | **the same value** as on `levyrail-api` |

No other service gets it (API and worker only; a test pins that in `render.yaml`). Staging and production use two different
values. Without the value on the API, the webhook endpoint routes are not registered (the dashboard page cannot create an
endpoint); without it on the worker, the worker sends no webhook and the deliveries wait. Nothing else changes.

## Create it (once per environment)

On your own machine:

```sh
openssl rand -base64 32
```

It prints one line of 44 characters ending in `=`. Put it in the password manager first, then into the two services:

1. Render → `levyrail-api` → Environment → `LEVYRAIL_PII_KEK` → paste → **Save only**.
2. Render → `levyrail-worker` → Environment → `LEVYRAIL_PII_KEK` → paste the same line → **Save only**.
3. **Deploy a specific commit** on each service (the commit that is live, or the release commit): the value is read at start-up.
4. Check: the API log has no line `api webhook endpoints: off` (it prints one only when the value is set but not usable; with no value the API prints nothing and the routes answer `404`), and the worker log has no line `worker webhook send: off`.

## Do not change it afterwards

A vault value is sealed under the key that was set when it was written, and the stored id of that key must match. If you set a
different value after an endpoint exists, that endpoint's secret can no longer be opened: its deliveries fail, and the only way
out is to switch it off and create a new one. There is no rotation procedure yet; ask on the tracker before changing the value.
Keep the old value in the password manager until a rotation procedure exists.
