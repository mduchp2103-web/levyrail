# Start here: check one write, from any tool that can send an HTTP request

Not tested inside Make, Zapier or another tool. The request below is replayed against a mock of the API;
check it in your own account.

Your automation makes a page in Notion, or publishes a product in Shopify, with its own key. One request
then asks Levyrail to read the source and say whether the write is there. You need no policy, no approval
and no budget for this.

## Before you start

1. **Connect the source.** In the Levyrail dashboard, open Connections and connect Notion with read-only access.
   In Notion, share the parent page with that connection too, so that Levyrail can read it. A Shopify store has no
   button there yet: it is connected [through the API](../docs/integrations/connectors.md#connect-your-read-only-key).
2. **Take an agent key** from the dashboard, a live one: a sandbox key cannot check a real source. Keep it in
   your tool's own store for secrets, never in a step's text or a screenshot. It is `{{agent_key}}` below.

## The steps

1. **Take the time before the write**, minus one minute, in UTC with three digits after the seconds:
   `2026-12-28T10:00:00.000Z`. It is `{{since}}`.
2. **Make the page** with your tool's own Notion step, once. Keep the `id` it returns: `{{page_id}}`. Turn off
   your tool's own resend for this step (automatic retry in Make, autoreplay in Zapier; check the current name in
   your account). If the step times out or fails, the page may still be there: **look in Notion before you run
   it again.**
3. **Ask Levyrail.** `POST {{base_url}}/v1/verifications` with these headers:

   - `Authorization: Bearer {{agent_key}}`
   - `Content-Type: application/json`
   - `Idempotency-Key: "{{run_id}}-verify"`, the quotes included. `run_id` comes from the item that starts the
     run, such as the id of an order.

   and this body:

   ```json
   {
     "type": "notion.create_page",
     "expected": { "parent": { "page_id": "{{parent_page_id}}" }, "title": "{{title}}" },
     "object": { "id": "{{page_id}}" },
     "since": "{{since}}"
   }
   ```

4. **Go on only when `verdict` is `VERIFIED`.** Every other verdict means "not confirmed": tell a person, and do
   not make the page again. In a `MISMATCH`, `failed` names the first place that differs, such as `title`.
5. **When `state` is `reading`,** there is no verdict yet. A little later, send the same request again with the
   same `Idempotency-Key`: it answers the same check and starts no other. With a key that may read, you can also
   use `GET {{base_url}}/v1/verifications/{{verification_id}}`.

The answer has a `verification_id`. **Open its receipt** in the Levyrail dashboard, at
`https://<your dashboard>/v/{{verification_id}}`. It is signed once Levyrail has signed it, and it has an evidence
pack once there is a verdict. For a signed `VERIFIED` you can also make a public link there.

## What often goes wrong

| The answer                           | Why, and what to do                                                                                                              |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `422 invalid_payload`                | `detail` names it. For `invalid_parent`, write the page's id in lower case with dashes (8-4-4-4-12)                              |
| `400 validation_failed`              | `errors[].path` names the field: `object.id` is empty when your Notion step's id is not mapped, `since` is not in the form above |
| `422 object_required`                | The body has no `object`                                                                                                         |
| `409 idempotency_key_mismatch`       | This `run_id` was used with another body, such as a new `since`: send the first body again, or give a new write its own `run_id` |
| `422 sandbox_not_verifiable`         | The key is a sandbox key                                                                                                         |
| `422 invalid_since`                  | The time is more than 7 days back, or in the future                                                                              |
| `NOT_FOUND`                          | Levyrail's read-only integration cannot see the page: share the parent page with it                                              |
| `UNVERIFIABLE`, code `no_credential` | No source is connected yet for this provider                                                                                     |
| No answer, a `5xx` or a `429`        | Send the same request again with the same `Idempotency-Key`, after `Retry-After` when there is one                               |

Text you map into the body must be valid inside JSON quotes: escape or remove a double quote, a backslash or a
line break in `title`.

## What can be checked today

`notion.create_page`, `notion.update_page`, `shopify.publish_product`, `shopify.publish_article` and
`shopify.refund_order`. What `expected` holds for each is in the
[API spec](../docs/api-spec-v1.md) (§4.20) and in [`connectors.md`](../docs/integrations/connectors.md).

## Next

When a person should approve an action **before** it happens, or it needs a budget, use the full workflow:
[`make`](make/README.md), [`zapier`](zapier/README.md) or [n8n](../integrations/n8n/README.md).
