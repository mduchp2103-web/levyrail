# Levyrail in Zapier: the sample workflow as custom requests

Not tested inside Zapier. These steps are replayed against a mock of the API; check them in your own account.

This is a template, not an official Zapier app and not a Zap to import. It is the six calls of the
[quickstart](../../docs/integrations/quickstart.md), taken from
[`templates/sample-workflow.json`](../sample-workflow.json); where they differ, the file and
[`docs/api-spec-v1.md`](../../docs/api-spec-v1.md) win. Placeholders such as `{{action_id}}` name a
value of that file: in Zapier, map the field of the step that gave it.

## Before you start

- **The key.** `{{agent_key}}` must not be typed into a shared Zap, a note or a screenshot. Keep it
  in the most private place your account offers for a header value (a stored connection or
  secret, if your plan has one; check in your account), limit who can open the Zap, and do not
  paste it into a step's test data.
- **Nothing about the tenant.** Do not add an org, client or agent field anywhere: the key says who
  you are.
- **One run id.** Add a first step that makes one UUID per run, for example a Code by Zapier step
  that returns `run_id` (check what your plan offers). Every keyed call below sends
  `"{{run_id}}-<step>"`, quotes included. When Zapier replays a step, it reuses the earlier steps'
  data, so the key stays the same; only a new run gets a new key.
- **Money is text.** `amount_micros` is a string of micro-units (`"250000"` is 0.25). Write it in
  the raw Data field with the quotes around the value. Do not pass it through a Formatter number
  step or a math step: that may turn it into a number or round it.

Every step below is **Webhooks by Zapier → Custom Request**, with Data as raw JSON and the header
`Content-Type: application/json` when there is a body.

## Step 1: propose (`POST /v1/actions`)

- URL `{{base_url}}/v1/actions`, method POST.
- Headers: `Authorization: Bearer {{agent_key}}`, `Idempotency-Key: "{{run_id}}-propose"`.
- Data:

```json
{
  "type": "http.request",
  "payload": { "method": "{{target_method}}", "url": "{{target_url}}", "summary": "{{summary}}" },
  "estimate": { "amount_micros": "{{amount_micros}}", "currency": "{{currency}}" },
  "expires_at": "{{expires_at}}"
}
```

- `expires_at` is a UTC time after now and at most 7 days away (a Formatter date step can make it;
  check the format in your account).
- Map from the reply: `action_id`, `snapshot_hash`, `policy.decision` (Zapier shows nested fields
  with its own labels; check them in the test data). With DENY, stop and read the receipt (step 6).

## Step 2: wait for a person (`GET /v1/actions/{id}`)

A person approves in the Levyrail dashboard, with their own login. The Zap never approves: the
decision call behind the dashboard (`POST /v1/approvals/{action_id}/decision`) takes a human key,
never `{{agent_key}}`, and it has no place in the Zap.

- Poll a bounded number of times: a loop of at most 20 rounds (Looping by Zapier, if your plan has
  it), each with Delay by Zapier (60 seconds or more) and the request: URL
  `{{base_url}}/v1/actions/{{action_id}}`, method GET, header `Authorization: Bearer {{agent_key}}`.
- Then a Filter that goes on only when `status.authorization` is `AUTHORIZED`. On `REJECTED`,
  `EXPIRED`, `CANCELLED` or `DENIED`, or after the last round, stop. Check in your account how a
  loop ends early; a separate Zap on a schedule that gives up after 20 checks also works.
- A `429` carries `Retry-After`: wait at least that long before the next read.

## Step 3: the execution token (`POST /v1/actions/{id}/execution-token`)

- URL `{{base_url}}/v1/actions/{{action_id}}/execution-token`, method POST, no data.
- Headers: `Authorization: Bearer {{agent_key}}`, `Idempotency-Key: "{{run_id}}-token"`.
- Map: `execution_token`, `expires_at` (ten minutes at most). The token is a secret: keep it out of
  notes and later steps that store data.

## Step 4: do the work

Your own steps, with your own credentials. If you do not know whether it worked (a timeout, an
error with no answer), do not run it again: go on to step 5 with `outcome` `unknown`.

## Step 5: report the result (`POST /v1/actions/{id}/result`)

- URL `{{base_url}}/v1/actions/{{action_id}}/result`, method POST.
- Headers: `Authorization: Bearer {{agent_key}}`, `Idempotency-Key: "{{run_id}}-result"`.
- Data (`outcome` is `succeeded`, `failed` or `unknown`; `amount_micros` is text):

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
  same body. Zapier can replay a failed step on its own (autoreplay, in the Zap or account
  settings; check the current setting name in your account). A replay reuses the earlier data, so
  the key stays the same: that is safe. Turning the Zap on again from the trigger is not: it is a
  new run with a new `run_id`, so it would be a second proposal.
- **No answer** (timeout, dropped connection) is an unknown outcome, not a failure: replay the step
  later with the same key, or read `GET /v1/actions/{id}`. Never repeat the work of step 4.
- A `409 idempotency_key_mismatch` means the key was used with another body: something changed
  between the first call and the replay. Stop and look; do not pick a new key on your own.
- Make sure a non-2xx answer stops the Zap as an error and is not mapped as data (check how your
  account shows a failed Custom Request).
