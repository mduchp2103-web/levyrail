# Levyrail in Zapier: the sample workflow as custom requests

Not tested inside Zapier. These steps are replayed against a mock of the API; check them in your own account.

**New here? Start with [one request that checks one write](../verify-first.md):** no policy, approval or budget
needed. This page is the full workflow, for an action that a person approves first.

This is a template, not an official Zapier app and not a Zap to import. It is the six calls of the
[quickstart](../../docs/integrations/quickstart.md), taken from
[`templates/sample-workflow.json`](../sample-workflow.json); where they differ, the file and
[`docs/api-spec-v1.md`](../../docs/api-spec-v1.md) win. Placeholders such as `{{action_id}}` name a
value of that file: in Zapier, map the field of the step that gave it.

## Before you start

- **The key.** `{{agent_key}}` must not be typed into a shared Zap, a note or a screenshot. Keep it
  in the most private place your account offers for a header value (a stored connection or
  secret, if your plan has one; check in your account), and limit who can open the Zap.
- **Stored run data.** Zap history keeps what each step sent, which may include the key header and
  the execution token (check what your account keeps and for how long). Choose one: either keep it
  and limit who can open the Zap and its history, or keep less, and accept that a failed run is
  finished by hand, started again with the same `run_id`.
- **Nothing about the tenant.** Do not add an org, client or agent field anywhere: the key says who
  you are.
- **One run id per business event.** Take `run_id` from the trigger item (the id of the order,
  row or message that starts the Zap), or store it with the item the first time and read it back.
  Every keyed call sends `"{{run_id}}-<step>"`, quotes included. Keep `run_id` to plain ASCII with no
  quotes or backslashes, not starting with `user:`, and short enough that the whole key stays within 255 characters. A new run with a new `run_id`
  makes a second proposal; the same `run_id` gets the first answer back.
- **Money is text.** `amount_micros` is a string of micro-units (`"250000"` is 0.25). Write it in
  the raw Data field with the quotes around the value. Do not pass it through a Formatter number
  step or a math step: that may turn it into a number or round it.

Every step below is **Webhooks by Zapier → Custom Request**, with Data as raw JSON and the header
`Content-Type: application/json` when there is a body.

**Two Zaps, so the work runs once.** Zap A: the trigger, then step 1, then store `run_id`,
`action_id` and a check count (Storage by Zapier, or a table; check what your plan offers). Zap B,
on a schedule: for each open action, step 2 once; when it says go, steps 3 to 6 and close it; when
it says stop, close it; otherwise add one to the count and close it at most 20 checks. Never put
step 4 inside a loop or a path that can pass twice (steps after a loop run once per pass).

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

- `target_url` must be `https` with no query string, `#fragment`, user name or password, and `target_method` upper case,
  or the answer is `422 invalid_payload`. `expires_at` is not compared on a resend: the same
  `Idempotency-Key` with a new `expires_at` gets the first action back, with its first expiry.
- Text you map into the body must be valid inside JSON quotes: a double quote, a backslash or a
  line break in it (a customer's note, an order title) must be escaped, or removed first. Otherwise
  the call fails with `400 validation_failed` and nothing is proposed, or worse, a backslash changes
  the text without an error (`C:\new` arrives with a line break in it).
- `expires_at` is a UTC time after now and at most 7 days away (a Formatter date step can make it;
  check the format in your account).
- Zapier sends the Data field exactly as typed and does not escape what you map into it. A quote,
  a backslash or a line break in `summary` (or in `target_url`) can break the JSON (`400` "body is
  not JSON") or change what is sent. Remove quotes, backslashes, tabs and line breaks from the text
  first (a Formatter text step), and check in your account.
- Map from the reply: `action_id`, `snapshot_hash`, `policy.decision` (Zapier shows nested fields
  with its own labels; check them in the test data). With DENY, stop and read the receipt (step 6).

## Step 2: wait for a person (`GET /v1/actions/{id}`)

A person approves in the Levyrail dashboard, with their own login. The Zap never approves: the
decision call behind the dashboard (`POST /v1/approvals/{action_id}/decision`) takes a human key,
never `{{agent_key}}`, and it has no place in the Zap.

- URL `{{base_url}}/v1/actions/{{action_id}}`, method GET, header `Authorization: Bearer {{agent_key}}`.
- A Filter goes on only when `status.authorization` is `AUTHORIZED` **and** `status.execution` is
  `NOT_STARTED`. Once the token of step 3 is issued, the execution is no longer `NOT_STARTED`, so a
  later check stops instead of running steps 3 to 6 again.
- Stop, and do nothing more, when `status.authorization` is `DENIED`, `REJECTED`, `EXPIRED`,
  `CANCELLED` or `INVALIDATED` (the action changed after it was shown), or when `status.execution`
  is `QUEUED`, `DISPATCHING`, `SUCCEEDED`, `FAILED` or `UNKNOWN`. Otherwise check again later.
- A `429` carries `Retry-After`: wait at least that long before the next read.

## Step 3: the execution token (`POST /v1/actions/{id}/execution-token`)

- URL `{{base_url}}/v1/actions/{{action_id}}/execution-token`, method POST, no data.
- Headers: `Authorization: Bearer {{agent_key}}`, `Idempotency-Key: "{{run_id}}-token"`.
- Map: `execution_token`, `expires_at` (ten minutes at most). Do the work and report before
  `expires_at`: after it the execution becomes `UNKNOWN`, and a later report is taken (`late: true`)
  does not change it, even for `succeeded`; a person settles it. Still send the report: its cost is
  recorded (or, if a person has already settled it, kept in a cost alert for them to read). A resend of this call returns the same token, expired or not. Check `expires_at` before
  step 4 and do not start the work if it has passed. A token that has not expired does not prove the
  work has not run: when this call was a resend and step 4 may already have started, do not run it;
  go on to step 5 with `outcome` `unknown`. The token is a secret: keep it out of notes and later steps that store data.

## Step 4: do the work

Your own steps, with your own credentials, once. If you do not know whether it worked (a timeout,
an error with no answer), do not run it again: go on to step 5 with `outcome` `unknown`.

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

- When the cost is not known, send this instead. The receipt then shows the cost as pending, not 0.
  Never send `"items": []` for an unknown cost: the API reads it as a cost of nothing, and the
  receipt shows 0. Never invent a `provider_request_id`. Send `"items": []` only when you know the
  work was free: the receipt then shows a cost of 0.

```json
{
  "execution_token": "{{execution_token}}",
  "outcome": "{{outcome}}",
  "cost": { "state": "unknown" }
}
```

- `provider_id` is lower case (`Stripe` gets a `400`). A `provider_request_id` the organisation has
  already reported is shown as `duplicate` and adds 0.
- Map: `execution_status`.

## Step 6: the receipt (`GET /v1/actions/{id}/receipt`)

- URL `{{base_url}}/v1/actions/{{action_id}}/receipt`, method GET, header
  `Authorization: Bearer {{agent_key}}`.
- Map what you need: `authorization`, `execution`, `verification`, `cost`, `evidence_level`. A
  reported result is `self_reported`, never `verified`.

## Errors and retries

- **Reads** (steps 2 and 6) may be repeated.
- **Keyed calls** (steps 1, 3 and 5) may be sent again only with the same `Idempotency-Key` and the
  same body, and only after a timeout, a dropped connection, a 5xx or a 429 (after `Retry-After`).
  Any other 4xx is an answer: stop and look. Zapier may replay a failed step on its own
  (autoreplay; check the current setting name in your account). A replay is safe only if it sends
  the same `run_id`; we expect it to reuse the earlier steps' data, but check that in your account.
  If it does not, turn autoreplay off for this Zap (in the Zap's settings, the autoreplay choice
  "Never replay"; check the name in your account).
- **`429 quota_exceeded`** (the daily action limit) has a `Retry-After` that runs to midnight UTC:
  do not hold the run open for it, start it again later with the same `run_id`.
- **`409 budget_exceeded` or `budget_blocked`, and `403 kill_switch_active`**: stop; a person must
  look. An action whose cost is unknown keeps its reserved amount until it is settled, so a few of
  them can use up a small budget.
- **No answer** is an unknown outcome, not a failure: replay the step later with the same key, or
  read `GET /v1/actions/{id}`. Never repeat the work of step 4.
- A `409 idempotency_key_mismatch` means the key was used with another body: something changed
  between the first call and the replay. Stop and look; do not pick a new key on your own.
- Make sure a non-2xx answer stops the Zap as an error and is not mapped as data (check how your
  account shows a failed Custom Request).
