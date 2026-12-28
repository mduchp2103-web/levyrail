# Levyrail in Make: the sample workflow as HTTP modules

Not tested inside Make. These steps are replayed against a mock of the API; check them in your own account.

**New here? Start with [one request that checks one write](../verify-first.md):** no policy, approval or budget
needed. This page is the full workflow, for an action that a person approves first.

This is a template, not an official Make app and not a blueprint to import. It is the six calls of
the [quickstart](../../docs/integrations/quickstart.md), taken from
[`templates/sample-workflow.json`](../sample-workflow.json); where they differ, the file and
[`docs/api-spec-v1.md`](../../docs/api-spec-v1.md) win. Placeholders such as `{{action_id}}` name a
value of that file: in Make, map the field of the module that gave it.

## Before you start

- **The key.** Keep `{{agent_key}}` in a Make connection or keychain, never typed into a module,
  a note or a screenshot. Make's HTTP app has a variant of the request module that takes an API key
  from a stored credential; use it if your account offers it (check the current module name).
- **Stored run data.** What Make keeps of a run (its history, and a failed run kept for a later
  retry) includes each module's inputs: the key header and the execution token. Choose one, and
  check the current setting names in your account: either keep that data and limit who can open
  the scenario and its history, or mark the data confidential so it is not kept, and accept that a
  failed run is finished by hand, started again with the same `run_id`.
- **Nothing about the tenant.** Do not add an org, client or agent field anywhere: the key says who
  you are.
- **One run id per business event.** Take `run_id` from the trigger item (the id of the order,
  row or message that starts the run), or store it with the item the first time and read it back.
  Every keyed call sends `"{{run_id}}-<step>"`, quotes included. Keep `run_id` to plain ASCII with no
  quotes or backslashes, not starting with `user:`, and short enough that the whole key stays within 255 characters. A rerun of the whole scenario
  with a new `run_id` makes a second proposal; the same `run_id` gets the first answer back.
- **Money is text.** `amount_micros` is a string of micro-units (`"250000"` is 0.25). Write the body
  as raw JSON with the quotes around the value, and map it from a text field. Do not pass it
  through a number function or a math formula: that may turn it into a number or round it.

Every module below is **HTTP → Make a request**, with Body type raw, Content type JSON
(`application/json`) when there is a body, and Parse response on.

**Two scenarios, so the work runs once.** Scenario A: the trigger, then step 1, then a data store
record with `run_id`, `action_id` and a check count. Scenario B, on a schedule: for each open record,
step 2 once; when it says go, steps 3 to 6 and close the record; when it says stop, close the
record; otherwise add one to the count and close the record at most 20 checks. Never put step 4
inside a loop or a path that can pass twice (a Repeater or an iterator runs the modules after it
once per pass).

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

- `target_url` must be `https` with no query string, `#fragment`, user name or password, and `target_method` upper case,
  or the answer is `422 invalid_payload`. `expires_at` is not compared on a resend: the same
  `Idempotency-Key` with a new `expires_at` gets the first action back, with its first expiry.
- Text you map into the body must be valid inside JSON quotes: a double quote, a backslash or a
  line break in it (a customer's note, an order title) must be escaped, or removed first. Otherwise
  the call fails with `400 validation_failed` and nothing is proposed, or worse, a backslash changes
  the text without an error (`C:\new` arrives with a line break in it).
- `expires_at` is a UTC time after now and at most 7 days away; build it with Make's date
  functions (check the format in your account).
- Make's raw JSON body does not escape what you map into it. A quote, a backslash or a line break
  in `summary` (or in `target_url`) can break the JSON (`400` "body is not JSON") or change what is
  sent. Build the body with the Create JSON module (keep `amount_micros` a Text field, not a
  number), or pass the text through Transform to JSON first (its output has its own quotes, so
  take the quotes around `{{summary}}` out of the body), and check in your account.
- Map from the reply: `action_id`, `snapshot_hash`, `policy.decision`. 201 is new, 200 is the same
  action again. With DENY, stop and read the receipt (step 6).

## Step 2: wait for a person (`GET /v1/actions/{id}`)

A person approves in the Levyrail dashboard, with their own login. The scenario never approves:
the decision call behind the dashboard (`POST /v1/approvals/{action_id}/decision`) takes a human
key, never `{{agent_key}}`, and it has no place in the scenario.

- URL `{{base_url}}/v1/actions/{{action_id}}`, method GET, header `Authorization: Bearer {{agent_key}}`.
- Go on only when `status.authorization` is `AUTHORIZED` **and** `status.execution` is
  `NOT_STARTED`. Once the token of step 3 is issued, the execution is no longer `NOT_STARTED`, so a
  later check stops instead of running steps 3 to 6 again.
- Stop, and do nothing more, when `status.authorization` is `DENIED`, `REJECTED`, `EXPIRED`,
  `CANCELLED` or `INVALIDATED` (the action changed after it was shown), or when `status.execution`
  is `QUEUED`, `DISPATCHING`, `SUCCEEDED`, `FAILED` or `UNKNOWN`. Otherwise check again later.
- A `429` carries `Retry-After`: wait at least that long before the next read.

## Step 3: the execution token (`POST /v1/actions/{id}/execution-token`)

- URL `{{base_url}}/v1/actions/{{action_id}}/execution-token`, method POST, no body.
- Headers: `Authorization: Bearer {{agent_key}}`, `Idempotency-Key: "{{run_id}}-token"`.
- Map: `execution_token`, `expires_at` (ten minutes at most). Do the work and report before
  `expires_at`: after it the execution becomes `UNKNOWN`, and a later report is taken (`late: true`)
  does not change it, even for `succeeded`; a person settles it. Still send the report: its cost is
  recorded (or, if a person has already settled it, kept in a cost alert for them to read). A resend of this call returns the same token, expired or not. Check `expires_at` before
  step 4 and do not start the work if it has passed. A token that has not expired does not prove the
  work has not run: when this call was a resend and step 4 may already have started, do not run it;
  go on to step 5 with `outcome` `unknown`. The token is a secret: keep it out of notes and logs.

## Step 4: do the work

Your own modules, with your own credentials, once. If you do not know whether it worked (a timeout,
a crash), do not run it again: go on to step 5 with `outcome` `unknown`.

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

- When the cost is not known, send this body instead. The receipt then shows the cost as pending, not 0.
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
  Any other 4xx is an answer: stop and look. Add an error handler to these modules that retries
  the same module with the same inputs for those cases only (check the current wording in your
  account). Do not use **Resume** with a made-up answer.
- **`429 quota_exceeded`** (the daily action limit) has a `Retry-After` that runs to midnight UTC:
  do not hold the run open for it, start it again later with the same `run_id`.
- **`409 budget_exceeded` or `budget_blocked`, and `403 kill_switch_active`**: stop; a person must
  look. An action whose cost is unknown keeps its reserved amount until it is settled, so a few of
  them can use up a small budget.
- **No answer** is an unknown outcome, not a failure: resend later with the same key, or read
  `GET /v1/actions/{id}`. Never repeat the work of step 4.
- A `409 idempotency_key_mismatch` means the key was used with another body: something changed
  between the first call and the resend. Stop and look; do not pick a new key on your own.
- Make the request module treat a non-2xx answer as an error (the option is "Evaluate all states as
  errors (except for 2xx and 3xx)"; check the name in your account), so a problem answer goes to the error handler and is not mapped as data.
