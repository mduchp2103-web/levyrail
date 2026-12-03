# Levyrail in Make: the sample workflow as HTTP modules

Not tested inside Make. These steps are replayed against a mock of the API; check them in your own account.

This is a template, not an official Make app and not a blueprint to import. It is the six calls of
the [quickstart](../../docs/integrations/quickstart.md), taken from
[`templates/sample-workflow.json`](../sample-workflow.json); where they differ, the file and
[`docs/api-spec-v1.md`](../../docs/api-spec-v1.md) win. Placeholders such as `{{action_id}}` name a
value of that file: in Make, map the field of the module that gave it.

## Before you start

- **The key.** Keep `{{agent_key}}` in a Make connection or keychain, never typed into a module,
  a note or a screenshot. Make's HTTP app has a variant of the request module that takes an API key
  from a stored credential; use it if your account offers it (check the current module name). Turn
  on the scenario setting that keeps run data out of the execution history (check the current
  setting name in your account), so the key and the execution token are not stored with each run.
- **Nothing about the tenant.** Do not add an org, client or agent field anywhere: the key says who
  you are.
- **One run id.** Add a first module (Tools → Set variable) that sets `run_id` to Make's `uuid`
  function, once per run. Every keyed call below sends `"{{run_id}}-<step>"`, quotes included.
  The key must stay the same when Make runs a module again, and change only for a new run.
- **Money is text.** `amount_micros` is a string of micro-units (`"250000"` is 0.25). Write the body
  as raw JSON with the quotes around the value, and map it from a text field. Do not pass it
  through a number function or a math formula: that may turn it into a number or round it.

Every module below is **HTTP → Make a request**, with Body type raw, Content type JSON
(`application/json`) when there is a body, and Parse response on.

## Step 1: propose (`POST /v1/actions`)

- URL `{{base_url}}/v1/actions`, method POST.
- Headers: `Authorization: Bearer {{agent_key}}`, `Idempotency-Key: "{{run_id}}-propose"`.
- Body:

```json
{
  "type": "http.request",
  "payload": { "method": "{{target_method}}", "url": "{{target_url}}", "summary": "{{summary}}" },
  "estimate": { "amount_micros": "{{amount_micros}}", "currency": "{{currency}}" },
  "expires_at": "{{expires_at}}"
}
```

- `expires_at` is a UTC time after now and at most 7 days away; build it with Make's date
  functions (check the format in your account).
- Map from the reply: `action_id`, `snapshot_hash`, `policy.decision`. 201 is new, 200 is the same
  action again. With DENY, stop and read the receipt (step 6).

## Step 2: wait for a person (`GET /v1/actions/{id}`)

A person approves in the Levyrail dashboard, with their own login. The scenario never approves:
the decision call behind the dashboard (`POST /v1/approvals/{action_id}/decision`) takes a human
key, never `{{agent_key}}`, and it has no place in the scenario.

- A Flow control → Repeater (20 repeats), then Tools → Sleep (60 seconds), then the request:
  URL `{{base_url}}/v1/actions/{{action_id}}`, method GET, header `Authorization: Bearer {{agent_key}}`.
- Then a filter that lets the run go on only when `status.authorization` is `AUTHORIZED`. On
  `REJECTED`, `EXPIRED`, `CANCELLED` or `DENIED`, or after the last repeat, stop. Check in your
  account how to end the repeats after the first match (or run this wait as its own scheduled
  scenario that gives up after 20 checks).
- A `429` carries `Retry-After`: wait at least that long before the next read.

## Step 3: the execution token (`POST /v1/actions/{id}/execution-token`)

- URL `{{base_url}}/v1/actions/{{action_id}}/execution-token`, method POST, no body.
- Headers: `Authorization: Bearer {{agent_key}}`, `Idempotency-Key: "{{run_id}}-token"`.
- Map: `execution_token`, `expires_at` (ten minutes at most). The token is a secret: keep it out of
  notes, logs and stored data.

## Step 4: do the work

Your own modules, with your own credentials. If you do not know whether it worked (a timeout, a
crash), do not run it again: go on to step 5 with `outcome` `unknown`.

## Step 5: report the result (`POST /v1/actions/{id}/result`)

- URL `{{base_url}}/v1/actions/{{action_id}}/result`, method POST.
- Headers: `Authorization: Bearer {{agent_key}}`, `Idempotency-Key: "{{run_id}}-result"`.
- Body (`outcome` is `succeeded`, `failed` or `unknown`; `amount_micros` is text):

```json
{
  "execution_token": "{{execution_token}}",
  "outcome": "{{outcome}}",
  "cost": {
    "state": "reported",
    "items": [
      {
        "provider_id": "{{provider_id}}",
        "provider_request_id": "{{provider_request_id}}",
        "amount_micros": "{{cost_amount_micros}}"
      }
    ]
  }
}
```

- Map: `execution_status`.

## Step 6: the receipt (`GET /v1/actions/{id}/receipt`)

- URL `{{base_url}}/v1/actions/{{action_id}}/receipt`, method GET, header
  `Authorization: Bearer {{agent_key}}`.
- Map what you need: `authorization`, `execution`, `verification`, `cost`, `evidence_level`. A
  reported result is `self_reported`, never `verified`.

## Errors and retries

- **Reads** (steps 2 and 6) may be repeated.
- **Keyed calls** (steps 1, 3 and 5) may be sent again only with the same `Idempotency-Key` and the
  same body. Add an error handler to each of these modules (right-click the module; check the
  current menu wording in your account). A handler that retries the same module with the same
  inputs keeps the key. Do not use **Resume** with a made-up answer, and do not rerun the whole
  scenario from the start: a rerun makes a new `run_id`, so it would be a second proposal.
- **No answer** (timeout, dropped connection) is an unknown outcome, not a failure: resend later
  with the same key, or read `GET /v1/actions/{id}`. Never repeat the work of step 4.
- A `409 idempotency_key_mismatch` means the key was used with another body: something changed
  between the first call and the resend. Stop and look; do not pick a new key on your own.
- Make the request module treat a non-2xx answer as an error (check the option name in your
  account), so a problem answer goes to the error handler and is not mapped as data.
