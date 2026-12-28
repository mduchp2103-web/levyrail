# Verified connectors

A connector gives an action type a typed payload and a **verification**: after your agent reports
the result, Levyrail reads the effect back from the provider with a **read-only** key you connected,
and the receipt says `verified` only when the provider confirms it. Levyrail never executes these
actions and never holds a key that can write: your agent does the write with its own credential
(`delegated` mode, see the quickstart).

Design: `docs/debut/f1-connectors-spec.md`, `docs/debut/f1b-google-webflow-connectors-spec.md` and `docs/debut/f1c-notion-shopify-content-spec.md`. This page is the public contract of the payloads.

## Try it against the mock

The mock API (`tests/contract/mock`, the one the SDK tests run against) serves a delegated
`stripe.refund` end to end and plays the verifier: after your report it reads the refunds it holds
and the receipt shows that read as a `connector_read` result (`VERIFIED`, `FAILED` or `UNKNOWN`).
Give it refunds with `POST /__mock/stripe-refunds` (a JSON list of `{id, payment_intent` or
`charge, amount` (the minor unit as text)`, currency, status, created` (Unix seconds)`}`, 204 on
success; it replaces the list), or `mock.setStripeRefunds([...])` from TypeScript. The other
connector types are accepted and validated by the mock but not read back (their receipt stays
`NOT_CHECKED`). The mock is not Stripe: it only shows what a client will see.

Two runnable examples do the whole `stripe.refund` flow (propose, approve, token, your Stripe call,
report, read the receipt) against it: [`packages/sdk-ts/examples/stripe-refund.ts`](../../packages/sdk-ts/examples/stripe-refund.ts)
and [`sdks/python/examples/stripe_refund.py`](../../sdks/python/examples/stripe_refund.py). Start the
mock (`pnpm exec tsx tests/contract/mock/cli.ts`) and run one with `LEVYRAIL_MOCK=1` (it then
tells the mock which refund "Stripe" holds, so the receipt is `verified`); without it the mock holds
no refund and the same run ends `self_reported` / `UNKNOWN`, which is what happens when your agent
reports a refund that Levyrail cannot see. The mock keeps the refunds it was given until it is
restarted or given a new list: reset it with `POST /__mock/stripe-refunds` and body `[]` before the
run without `LEVYRAIL_MOCK`, or the run is judged against the old refund (`UNKNOWN`
`same_second_as_token`, or `FAILED` `object_older_than_token` later). Against a real deployment leave `LEVYRAIL_MOCK` out.

**From n8n, the MCP server or a template.** A connector action is an ordinary delegated proposal:
n8n **Propose Action** takes Type `stripe.refund` and the payload above as JSON; the MCP
`propose_action` tool takes `type: "stripe.refund"`, the same `payload` and `estimate` (a declared
`0`); the LangChain tool and the Make/Zapier steps do the same with the type and payload in the
request body. Nothing else changes: the rest of the flow (wait for the approval, the execution
token, your own call to Stripe, the report with the refund id as `external_action_id`, the receipt)
is the sample workflow's. Your agent makes the Stripe call, never Levyrail.

## Connect your read-only key

Verification reads the provider with a key **you** connect. The routes are `implemented` (spec
[§6.6a](../api-spec-v1.md)) and are for a signed-in person of the org: they need a **session** and the
`X-CSRF-Token` header. An agent key gets `403 wrong_principal_kind`; a human API key
`403 session_required`. The dashboard has no connectors page yet (coming); until it does, a
signed-in client sends these calls. This is what it sends.

| Call                                  | What it does                                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `GET /v1/connectors/accounts`         | The org's accounts, live and revoked, newest first, at most 100 (`more` says there are others).  |
| `POST /v1/connectors/accounts`        | Connects one. `201` with the account.                                                            |
| `DELETE /v1/connectors/accounts/{id}` | Revokes it and deletes the stored secret. `200` with `revoked_at`; the same call again is `200`. |

`POST` and `DELETE` need the `admin` role or above (ADR-017 §2.2). A `viewer` or `approver` gets
`403 insufficient_role` with `required_role: "admin"`, before the body (for `POST`) or the id (for `DELETE`) is looked at; that refusal is not
counted toward the ten `POST`s an hour. Listing the accounts is open to every role; the count of an
account's public links (`GET /v1/connectors/accounts/{id}/public-links`) needs `admin`, as the
role that revokes.

```json
{
  "provider": "stripe",
  "label": "Main Stripe, read only",
  "secret": "rk_live_…",
  "read_only_confirmed": true
}
```

- `provider` is `stripe`, `shopify` or `notion`. Shopify also needs `host`: `<shop>.myshopify.com`,
  lower case; the other two refuse a `host`. `slack` and `gmail` are not connectable at the debut.
- `secret` is the key you paste: 1 to 4096 visible ASCII characters. `read_only_confirmed` must be
  `true`: it is your statement that the key cannot write.
- Levyrail makes at most one bounded `GET` to the provider with the key, and only if it passes seals and stores it.
  The answer, a log line or an error never holds the secret or any part of it.
- One live account per provider: a second `POST` is `409 connector_exists`; revoke the first.
- At most ten `POST`s per org per hour, refused ones included (`429 rate_limited`, `Retry-After` in seconds).

| Code                   | Status | Meaning                                                                                                                                                                                                                   |
| ---------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `credential_can_write` | 422    | A secret key, a `write_` scope, or no confirmation. Nothing is stored.                                                                                                                                                    |
| `credential_refused`   | 422    | The provider refused the key (a 4xx other than 429) or its answer does not show the read Levyrail needs (Shopify: at least one of `read_orders`, `read_products`, `read_content`, and no other scope). Nothing is stored. |
| `connector_exists`     | 409    | The org already has a live account of this provider.                                                                                                                                                                      |
| `provider_unavailable` | 503    | The check timed out or the provider answered 429 or 5xx. Nothing is stored; retry it.                                                                                                                                     |
| `service_unavailable`  | 503    | This server has no key to seal secrets with: connecting is not configured there.                                                                                                                                          |

You can connect any of the three by pasting a read-only key. Each Shopify type reads with its own
scope: `read_orders` for `shopify.refund_order`, `read_products` for `shopify.publish_product`,
`read_content` for `shopify.publish_article`.

A pasted Shopify key keeps the read scopes it was granted, as checked at connect. A Shopify check
whose type needs a scope the key does not have ends `unknown` with `scope_missing`. A Shopify key
pasted before this was fixed (issue [#1146](https://github.com/mduchp2103-web/levyrail/issues/1146))
has no stored scopes: revoke the account and paste the key again.

### Connect buttons (Notion and Shopify `implemented`; Webflow and Google `planned`)

You can also connect Notion or Shopify by signing in to the provider, instead of pasting a key
(api-spec [§6.6b](../api-spec-v1.md), ADR-011 §2.5). The two routes exist only on a server where
sign-in is set up and the provider's app is configured (`LEVYRAIL_OAUTH_NOTION_CLIENT_ID` and
`LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET`, or the Shopify pair); otherwise `start` answers `404` (with
no provider configured, both routes do). The dashboard page the callback sends
you back to, `/connectors`, is coming. Webflow and Google are **not served yet**: they depend on
ADR-011b and on provider checks not done yet, so their details below can still change.

A button stores the same account object as a pasted key, under the same read-only rule: a grant
that can write is refused, and nothing is stored. A grant that expires (it comes with an expiry,
or, for Shopify, with a refresh token) is refused too, with `oauth_failed`. Notion always sends a
refresh token and documents no expiry: the button accepts that answer, uses the access token and
drops the refresh token. If the access token later stops working, revoke the Notion account and
connect it again. The Shopify button asks for `read_orders`
only, and its scopes are stored: it serves `shopify.refund_order`, and the two Shopify content
types then end `unknown` with `scope_missing`.

1. `POST /v1/connectors/oauth/{provider}/start` (session, CSRF and the `admin` role) answers `200 { "authorize_url" }`.
   Open that address in the same browser (it sets a cookie that binds the flow to it).
2. You approve at the provider. The provider sends you back to
   `GET /v1/connectors/oauth/{provider}/callback`. In every case it can, it answers `303`:
   - to `/connectors?connected=<provider>` when the account is stored (`search_console` for
     Google);
   - to `/connectors?error=<code>` when it is not.

| Provider  | `start` body     | What you grant                                               | Checked before storing                                                                                     |
| --------- | ---------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `notion`  | none             | Read content only                                            | The same check as a pasted key.                                                                            |
| `shopify` | `{ "shop" }`     | `read_orders`                                                | The `shop` matches the one you started with. Shopify's signature is valid. The same check as a pasted key. |
| `webflow` | none             | Site and CMS read only (scope names confirmed before launch) | Every scope of the token is a read scope, the token does not expire, and one read of the site answers.     |
| `google`  | `{ "site_url" }` | `webmasters.readonly`, nothing else (Search Console)         | You own `site_url`: Google gives you a permission level other than "unverified user" on it.                |

Errors of `start`, before any redirect (the Google ones are planned and not in api-spec yet):

- `400 validation_failed`: Shopify without a valid `shop`, or a `shop` for another provider.
- `404`: the provider is unknown, or not configured on this server.
- `409 connector_exists`: you already have a live account of this provider (or this site).
- `409 connector_limit`: Google only, the org already has 50 live Search Console sites.
- `422 invalid_site_url`: Google only, `site_url` is not a valid site (see below).
- `503 service_unavailable`: the server cannot store secrets right now.

Search Console will differ from the others:

- **One account per site.** The provider `google` will store an account of provider
  `search_console`, one per site, and up to 50 live sites per org. `site_url` is
  `sc-domain:<domain>` or an `https://` URL prefix; `http://` is refused. Levyrail will store one
  canonical form of it (lower-case host, no default port, a `/` at the end), so two spellings of one
  site are one account.
- **The grant can stop working.** Levyrail will keep only Google's refresh token, sealed like any
  key. Google can drop the grant: you removed it, changed your password, or the same Google
  account granted Levyrail too many times. Then the checks of that site end as unknown, never as a
  pass, and the dashboard asks you to reconnect that one site. Reconnecting creates a new account
  for the site and revokes the old one.
- **Disconnecting** deletes Levyrail's copy of the grant. It will not end the grant at Google: to do
  that, remove Levyrail under Google Account → Security → Third-party apps.

For every provider, disconnect is the same `DELETE` as for a pasted key. It deletes Levyrail's
stored secret; it does not end the grant at Notion or Shopify. To end it, remove the app there.

Errors after `/connectors?error=`:

- `oauth_denied`: you declined at the provider.
- `oauth_failed`: the flow is invalid, used or expired, the provider's answer is not usable, or
  Google gave no refresh token.
- `provider_unavailable`: the provider did not answer; try again later.
- `scope_refused`: the grant asks for more, or other, than the table says.
- `connector_exists`: a live account of this provider (or site) appeared while you were away.
- `credential_refused`: the check of the last column failed.
- `rate_limited`: too many tries; wait and start again. Planned with Webflow and Google; the
  Notion and Shopify routes do not send it.

## `stripe.refund`

Propose it like any delegated action (`POST /v1/actions`, `type: "stripe.refund"`):

```json
{
  "type": "stripe.refund",
  "payload": {
    "payment_intent": "pi_3Abc",
    "amount": { "amount_micros": "50000000", "currency": "USD" },
    "reason": "requested_by_customer"
  },
  "estimate": { "amount_micros": "0", "currency": "USD" },
  "expires_at": "2026-12-06T00:00:00Z"
}
```

| Field                        | Rule                                                                                                                                                                                                                                                                                      |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `payment_intent` or `charge` | Exactly one. `pi_…`, or `ch_…` / `py_…`.                                                                                                                                                                                                                                                  |
| `amount`                     | `{amount_micros, currency}`, integer string, positive. Must be a whole minor unit of the currency (50.00 USD is `50000000`; 12.345678 USD is refused, never rounded). Currencies: AUD BRL CAD CHF CZK DKK EUR GBP HKD HUF INR MXN NOK NZD PLN RON SEK SGD USD, and JPY KRW (no decimals). |
| `reason`                     | `duplicate`, `fraudulent`, `requested_by_customer`.                                                                                                                                                                                                                                       |
| `account`                    | Optional. Your connected Stripe account (UUID); the only one if absent.                                                                                                                                                                                                                   |

A refused payload is `422 invalid_payload` with one of: `unknown_field`, `missing_field`,
`invalid_payment`, `invalid_amount`, `invalid_currency`, `invalid_reason`, `invalid_account`.

**The estimate is the cost of the call, and it is `0`.** A refund is your customer's money moving,
not a cost Levyrail meters, so it never holds your AI budget (a 500 USD refund cannot block a 100 USD
budget). Declaring the refund amount as the estimate is refused (`422`, `invalid_estimate`).
Policy for refunds is by action type and host today (`stripe.refund` → require approval or deny);
a threshold on the refund amount comes with a later policy condition.

### What the receipt says

After your agent calls Stripe it reports the refund id as `external_action_id`. Levyrail lists the
payment's refunds with your read-only key and shows `verified` only if **all** hold: the refund
belongs to the payment you named; it is `succeeded`; the amount and currency match; it was created
after the moment your execution token was issued, compared by the whole second as Stripe stamps it
(an older refund of the same payment proves nothing; one stamped in the very same second as the
token cannot be told from an earlier one, so it is not verified); and no other action of your org was already verified by that refund.

Otherwise the action stays `self_reported` with the reason visible and is **never** `verified`:

| What the read showed                                       | Receipt                                                                         |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------- |
| A different amount, currency or status, or an older refund | `mismatch`, with the failing check named                                        |
| The refund id is already the proof of another action       | `mismatch`, `object_reused`                                                     |
| Stripe says `pending` or `requires_action`                 | pending, not passed                                                             |
| The id your agent reported is a refund of ANOTHER payment  | `mismatch`, `wrong_parent` (Stripe only: Shopify has no lookup by refund id)    |
| The id your agent reported is not a refund of this payment | `reported_not_in_payment`; nothing is concluded                                 |
| A refund stamped in the same second as the token           | `same_second_as_token`; nothing is concluded (Stripe and Shopify stamp seconds) |
| No read-only key connected, Stripe unreachable, a cut list | `no_credential` / `provider_unavailable` / `read_failed`; nothing is concluded  |

A contradiction is shown plainly, never softened into a pass, and nothing is resent. The stored
evidence is ids, statuses, amounts and times only: no card, no customer name, no message body.

**The `reason` is not compared.** It is part of what a person approved, but the refund's reason is
not read from Stripe and is not in the evidence: a refund made with another reason is still
`verified`, and the receipt cannot show the difference.

**The receipt does not say whether the refund was made in test mode.** Stripe keeps test and live
data apart by the key. With a test key connected, a `verified` refund is a test refund and no money
moved. Connect a live read-only key for real refunds.

If your agent never reported an id (it crashed after the call), Levyrail looks for one refund of the
payment, with the same amount and currency, made after the token: the evidence then says
`matched_by: "search"` (a person may have made it by hand).

**The same refund twice is not `verified`.** When a refund passes and the payment has a second one
of the same amount and currency, not failed or canceled and not made before the token, the check is
`ambiguous` and concludes nothing, also when your agent reported one of them: the money may have
gone back twice, so look at the payment. The same holds for `shopify.refund_order`. For
`woocommerce.refund_order` it holds when your agent reported no id; a reported refund is read alone,
so an equal one beside it is not seen yet.

## `shopify.refund_order`

```json
{
  "type": "shopify.refund_order",
  "payload": {
    "shop": "acme-store.myshopify.com",
    "order_id": "450789469",
    "amount": { "amount_micros": "25500000", "currency": "EUR" },
    "reason": "Customer returned the item"
  },
  "estimate": { "amount_micros": "0", "currency": "EUR" },
  "expires_at": "2026-12-06T00:00:00Z"
}
```

| Field      | Rule                                                                                               |
| ---------- | -------------------------------------------------------------------------------------------------- |
| `shop`     | Exactly `<name>.myshopify.com` (lower case, no scheme, port or path). Must be your connected shop. |
| `order_id` | Plain digits, no leading zero.                                                                     |
| `amount`   | As for Stripe: a whole minor unit of the currency, never rounded.                                  |
| `reason`   | Readable text, 1 to 200 characters, no control character.                                          |
| `account`  | Optional. Your connected Shopify account (UUID); the only one if absent.                           |

A refused payload is `422 invalid_payload` with one of: `unknown_field`, `missing_field`,
`invalid_shop`, `invalid_order`, `invalid_amount`, `invalid_currency`, `invalid_reason`,
`invalid_account`. The estimate is `0`, as for Stripe.

**Your read-only token only ever goes to the shop you connected.** The host is taken from your
connected account, never from the payload: a `shop` that is not your account's is refused at
propose (`422 invalid_payload`, `account_mismatch`) and again when the read is made, and then nothing is sent.

Levyrail reads the order's refunds and shows `verified` only if the refund belongs to that order,
every refund transaction succeeded, the transactions add up to the amount and currency, and it was
created after your token (by the second; the token's own second proves nothing), and no other action already used it. The table above
applies unchanged; Shopify's `pending`, and a status Levyrail does not know, are pending; `failure` and `error` are a `mismatch`.

**The `reason` is not compared**: it is for the approver only, is not read from Shopify and is never
in the evidence, so a refund made with another reason is still `verified`.

## `notion.update_page`

```json
{
  "type": "notion.update_page",
  "payload": {
    "page_id": "59833787-2cf9-4fdf-8782-e53db20768a5",
    "properties": { "Status": "Done", "Count": 3, "Paid": true }
  },
  "estimate": { "amount_micros": "0", "currency": "USD" },
  "expires_at": "2026-12-06T00:00:00Z"
}
```

| Field        | Rule                                                                                                                                                     |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `page_id`    | A lower-case UUID with hyphens (not a URL, not a path).                                                                                                  |
| `properties` | 1 to 50 properties. Name: 1 to 100 characters. Value: a string (at most 2000 characters, may be empty), a whole number, or `true`/`false`. Nothing else. |
| `account`    | Optional. Your connected Notion account (UUID); the only one if absent.                                                                                  |

A decimal such as `12.5` goes as the string `"12.5"` and is compared as text: the payload never
carries a float. A refused payload is `422 invalid_payload` with one of: `unknown_field`,
`missing_field`, `invalid_page`, `invalid_properties`, `invalid_account`. The estimate is `0`:
updating a page spends nothing of your AI budget.

Levyrail reads the page with your read-only integration (a "read content" integration, never one that
can write) and shows `verified` only if the page is the one you named, is not archived, **every
property you named holds the kind and value you proposed**, and the page was edited at or after the
minute your token was issued. Values that were already equal prove nothing on a page that was not
edited since. Notion rounds the edit time to the minute, so an edit earlier in the same minute as the
token is accepted (one stated minute of doubt); an edit in an earlier minute is a `mismatch`.
The evidence holds the page id, the edit time, `active` or `archived`, and how many properties were
checked: never a property name or a value. One edit verifies one action, so two actions cannot both
claim the same edit (`object_reused`).
Two honest actions on the same page within one minute therefore end `object_reused` for the second:
send them a minute apart, or accept `self_reported` for it.

A `date` property is compared as text: the port gives Notion's `start` as the ISO 8601 string,
without an end and without a time zone change, so send exactly that string (for example
`"2026-12-05"` or `"2026-12-05T10:00:00.000+00:00"`), or your value will not match.

One limit to know: Notion's edit time belongs to the whole page. If every property you named already
held your values, and someone edits any other property after your token was issued, the action can
show `verified` though your agent wrote nothing. A later version will record the values when the
token is issued and verify only a change.

## `webflow.publish_item`

Status: the payload and its read-back are defined; connecting a Webflow account comes in a later
release, and until then such an action ends `self_reported` / `no_credential`.

```json
{
  "type": "webflow.publish_item",
  "payload": {
    "collection_id": "6512a3f4b5c6d7e8f9a0b1c2",
    "item_id": "6512a3f4b5c6d7e8f9a0b1d3",
    "fields": { "name": "Spring sale", "price-eur": 49, "featured": true }
  },
  "estimate": { "amount_micros": "0", "currency": "USD" },
  "expires_at": "2026-12-10T00:00:00Z"
}
```

| Field           | Rule                                                                                                                             |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `collection_id` | 24 lower-case hexadecimal characters (Webflow's id; not a URL, not a path).                                                      |
| `item_id`       | 24 lower-case hexadecimal characters.                                                                                            |
| `fields`        | 1 to 50 fields by their Webflow field slug, with the value rules of `notion.update_page` (text, a whole number, `true`/`false`). |
| `account`       | Optional. Your connected Webflow account (UUID); the only one if absent.                                                         |

A refused payload is `422 invalid_payload` with one of: `unknown_field`, `missing_field`,
`invalid_collection_id`, `invalid_item_id`, `invalid_fields`, `invalid_account`. The estimate is
`0`.

Your agent updates the item and publishes it with its own Webflow token. Levyrail then reads the
**live** item (`GET /v2/collections/{collection_id}/items/{item_id}/live`) with your read-only site
token and shows `verified` only if the item is live (neither a draft nor archived), **every field you
named holds the value you proposed**, and it was published at or after the moment your token was
issued. A publish earlier in the token's own second is `unknown` (`same_second_as_token`), since the
two clocks differ; an earlier publish is a `mismatch`. An item that is not live in that collection is
`unknown` (`item_not_found`), and one that was never published is `unknown` (`not_published`):
neither proves that nothing was written. The read is of the site's primary locale. The evidence
holds the item id, the publish time, `live`, `draft` or `archived`, and how many fields were checked:
never a field name or value. One publish verifies one action (`object_reused` for a second). As
with Notion, if every field already held your values, any publish after your token shows `verified`.

## `search_console.submit_sitemap`

Status: the payload and its read-back are defined; connecting a Search Console property comes in a
later release, and until then such an action ends `self_reported` / `no_credential`.

```json
{
  "type": "search_console.submit_sitemap",
  "payload": {
    "site_url": "sc-domain:example.com",
    "feedpath": "https://www.example.com/sitemap.xml"
  },
  "estimate": { "amount_micros": "0", "currency": "USD" },
  "expires_at": "2026-12-10T00:00:00Z"
}
```

| Field      | Rule                                                                                                                                                                                                                        |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `site_url` | The Search Console property: `sc-domain:<domain>` or an `https://` URL prefix. Levyrail keeps one form of it: lower-case host, no default port, a `/` at the end. No userinfo, query, fragment or IP address; ≤ 2048 bytes. |
| `feedpath` | The sitemap's `https` URL, under the property (on the domain or a subdomain of it, or starting with the URL prefix). No userinfo or fragment; ≤ 2048 bytes.                                                                 |
| `account`  | Optional. Your connected Search Console property (UUID). If absent, the property whose `site_url` this is.                                                                                                                  |

A refused payload is `422 invalid_payload` with one of: `unknown_field`, `missing_field`,
`invalid_site_url`, `invalid_feedpath`, `invalid_account`. The estimate is `0`.

Your agent submits the sitemap with its own Google access. Levyrail then reads the sitemap's record
(`GET /webmasters/v3/sites/{site_url}/sitemaps/{feedpath}`) with your read-only grant, and shows
`verified` only if:

- the record is of that sitemap;
- it was submitted at or after the moment your token was issued;
- Google has downloaded it since that submission;
- and Google found no error.

Other outcomes:

- A submission earlier in the token's own second is `unknown` (`same_second_as_token`). An earlier
  submission is a `mismatch`.
- While Google has not downloaded it yet, the action stays `unknown` (`pending`), and Levyrail reads
  again.
- Errors on that download are a `mismatch` (`status`).
- A sitemap Google does not list is `unknown` (`item_not_found`).
- A count that is not a whole number is `unknown` (`malformed`).

The evidence holds the submission and download times, `pending` or `downloaded`, and the number of
errors and warnings. It never holds the site or the sitemap URL: its id is a SHA-256 of the two
with the submission time. One submission verifies one action (`object_reused` for a second).
Google keeps one record per sitemap, so a person who resubmits the same sitemap after your token
also shows `verified`.

## Content writes: `notion.create_page`, `shopify.publish_product`, `shopify.publish_article`

Status: the three types can be proposed, in `delegated` mode only, and are verified by an
independent read (spec [F1c](../debut/f1c-notion-shopify-content-spec.md)). A `shop` that is not your
connected account's is refused at propose (`422 invalid_payload`, `account_mismatch`). The Shopify read needs
the scope of its type (`shopify.publish_product`: `read_products`, `shopify.publish_article`:
`read_content`); without it the action ends `unknown` (`scope_missing`).

```json
{
  "type": "notion.create_page",
  "payload": {
    "parent": { "database_id": "59833787-2cf9-4fdf-8782-e53db20768a5" },
    "title": "Brief: spring campaign",
    "properties": { "Status": "Draft" }
  },
  "estimate": { "amount_micros": "0", "currency": "USD" },
  "expires_at": "2026-12-10T00:00:00Z"
}
```

| Field        | Rule (`notion.create_page`)                                                                                                |
| ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `parent`     | `{ "page_id": … }` or `{ "database_id": … }`: a lower-case UUID with hyphens.                                              |
| `title`      | 1 to 2000 characters; a line break is allowed, no other control character.                                                 |
| `properties` | Optional; if present, 1 to 49 properties with the rules of `notion.update_page`; the page title goes in `title`, not here. |
| `account`    | Optional. Your connected Notion account (UUID); the only one if absent.                                                    |

```json
{
  "type": "shopify.publish_article",
  "payload": {
    "shop": "acme.myshopify.com",
    "blog_id": "841564295",
    "handle": "spring-sale",
    "title": "Spring sale"
  },
  "estimate": { "amount_micros": "0", "currency": "USD" },
  "expires_at": "2026-12-10T00:00:00Z"
}
```

| Field     | Rule (`shopify.publish_product`, `shopify.publish_article`)                                        |
| --------- | -------------------------------------------------------------------------------------------------- |
| `shop`    | Exactly `<name>.myshopify.com` (lower case, no scheme, port or path). Must be your connected shop. |
| `blog_id` | Article only. Plain digits, no leading zero (a string).                                            |
| `handle`  | 1 to 255 of `a-z`, `0-9` and `-`, starting and ending with a letter or digit.                      |
| `title`   | 1 to 255 characters, one line, no control character.                                               |
| `account` | Optional. Your connected Shopify account (UUID); the only one if absent.                           |

A refused payload is `422 invalid_payload` with one of: `unknown_field`, `missing_field`,
`invalid_parent`, `invalid_title`, `invalid_properties` (Notion), `invalid_shop`, `invalid_handle`,
`invalid_blog` (Shopify), `invalid_account`. A `shop` that is not your account's will be refused at
propose (`422`, code `account_mismatch`) and again when the read is made, as for
`shopify.refund_order`. The estimate is `0`.

Your agent creates or publishes with its own token. For Notion it reports the new page's id at
`POST /v1/actions/{id}/result`; with no id the action ends `unknown` (`reported_missing`). Share the
parent page or database with your read-only Notion integration, or every read is `unknown`
(`item_not_found`). Levyrail then reads the object with your read-only credential and shows
`verified` only if:

- **Notion:** the page is under the parent you named, has your title (and properties), is neither
  archived nor in the trash, and was created at or after the minute your token was issued (Notion
  rounds to the minute).
- **Shopify:** exactly one product (or article in that blog) has your handle, it has your title, a
  product is `active`, and it was **published after** your token was issued, by the second. One
  published in the token's own second is `unknown` (`same_second_as_token`); one published earlier
  is a `mismatch`, even with the right title. One not yet published (no publication time, or a
  scheduled one) is `unknown` (`not_published`): it may still go live. A product that is published
  but not `active` (draft, archived or unlisted) is a `mismatch` (`status`).
  `updated_at` never counts.

An object that cannot be found is `unknown` (`item_not_found`), never a fail. A Shopify account
without the scope for the type ends `unknown` (`scope_missing`). **The page or article body is not
checked**, only its title, place and state, and the receipt will say so. The evidence holds the
object id, its time and its state, and for Notion how many fields were checked: never a title, a
property value or a handle. A Shopify object that is not yet published has no id in the evidence.
One object verifies one action (`object_reused` for a second).

Two limits to know. On Notion, a page that someone else created under the same parent, in the same
minute and with the same title passes if your agent reports its id. On Shopify, an object that a
person publishes by hand after your token, with the approved title, shows `verified` in the same
way. On Notion this rests on the page id your agent reports; on Shopify on the handle in the
approved payload.

## Undo reverses: `shopify.unpublish_product`, `shopify.unpublish_article` (planned)

The reverses of `shopify.publish_product` and `shopify.publish_article` (ADR-020 §3.2). They are
proposed only through the undo route (`POST /v1/actions/{id}/undo`), which builds the payload from
the original's evidence; `POST /v1/actions` refuses them with `422 invalid_payload` /
`undo_only_type`. The agent unpublishes with its own token (delegated); Levyrail reads the object
back by id with the same read-only key as the forward type.

- **What passes:** the payload's object (and blog), not published (`published_at` null; a product
  is also `draft`), and its latest `unpublished` event is after the undo's execution token, by the
  second (ADR-020 A2). `updated_at` is not used: it moves on any change.
- **What does not:** still published, or another object, is a mismatch (`status`, `wrong_parent`);
  an event before the token is `object_older_than_token`. No `unpublished` event is `unknown` /
  `no_unpublish_event`; the token's own second is `unknown` / `same_second_as_token`.
- **Evidence:** `object_id` is `<id>@<event time>` for a pass (the bare `<id>` when there is no
  event), `object_status` is the product status or `hidden`/`published` for an article, and
  `last_edited_time` is the event time in UTC.

## `gmail.send_message`

```json
{
  "type": "gmail.send_message",
  "payload": {
    "to": ["ana@example.com"],
    "subject": "Your invoice",
    "body_sha256": "<sha-256 of the body, 64 lower-case hex characters>"
  },
  "estimate": { "amount_micros": "0", "currency": "USD" },
  "expires_at": "2026-12-06T00:00:00Z"
}
```

Levyrail never sees the body: send its SHA-256, and the approver sees the subject and the
recipients. `to` is 1 to 20 plain addresses (no `Name <a@b>`, no commas, none twice); `subject` is
1 to 200 characters on one line. A refused payload is `422 invalid_payload` with one of
`unknown_field`, `missing_field`, `invalid_to`, `invalid_subject`, `invalid_body_hash`.

**At the debut a Gmail action is never `verified`.** There is no read of your mailbox: the receipt
shows what your agent reported, as `self_reported`. Reading the sent message back comes after
Google's review of the read scope.

## `slack.post_message`

```json
{
  "type": "slack.post_message",
  "payload": {
    "channel": "C0123456789",
    "text_sha256": "<sha-256 of the message text>",
    "summary": "Weekly report posted"
  },
  "estimate": { "amount_micros": "0", "currency": "USD" },
  "expires_at": "2026-12-06T00:00:00Z"
}
```

| Field         | Rule                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `channel`     | A Slack conversation id (`C…`, `G…`, `D…`), never a name such as `#general`.                                             |
| `text_sha256` | 64 lower-case hex characters: the hash of the text, which Levyrail never receives. The hash of an empty text is refused. |
| `summary`     | What the approver reads: 1 to 200 characters on one line.                                                                |
| `account`     | Optional. Your connected Slack account (UUID); the only one if absent.                                                   |

A refused payload is `422 invalid_payload` with one of `unknown_field`, `missing_field`,
`invalid_channel`, `invalid_text_hash`, `invalid_summary`, `invalid_account`. The estimate is `0`.

Levyrail reads the channel's recent messages with your read-only token and shows `verified` only if
a message in that channel carries the hash of your text and was posted at or after your token (compared
exactly; one posted just before it in its own second might be clock skew and is not verified). The evidence holds the message id and time, never the text. Until a Slack developer account
exists this read is served by a mock, so a Slack action in the beta shows the mock's answer.

Two things to know about the hash:

- **Which text is hashed.** Slack stores some text rewritten (`&` as `&amp;`, `<` and `>` escaped,
  links as `<url|label>`, user mentions as `<@U…>`). The port hashes the text **as Slack returns it**,
  so your agent must hash the text in that stored form (send already-escaped text, or hash the
  escaped form). If it hashes the raw text the message does not match: the action ends
  `self_reported` / `text` mismatch. That is the safe side, never a false `verified`.
- **A short or guessable text can be recovered from its hash.** "ok" or "done" has a known SHA-256, so
  for such texts the hash hides nothing. Levyrail stores the hash and never the text; do not rely on
  the hash as a secret for text that can be guessed.

**Only the `text` is compared.** Blocks, files and attachments of the message are not compared and are
not in the evidence: a message that carries your approved text and something else as well is still
`verified`. When a message has blocks, Slack shows them in place of the `text`, so send what must be
checked as `text`, without blocks.

## `discord.post_message` (planned)

**Planned: `POST /v1/actions` does not accept this type yet, and no Discord server can be connected
yet.** The payload below is the contract the adapter checks; the spec is
[`docs/connectors/discord.md`](../connectors/discord.md) and the decision is ADR-029.

```json
{
  "type": "discord.post_message",
  "payload": {
    "guild_id": "100000000000000001",
    "channel_id": "200000000000000001",
    "text_sha256": "<sha-256 of the message content as Discord returns it>",
    "summary": "Weekly report announced"
  },
  "estimate": { "amount_micros": "0", "currency": "USD" },
  "expires_at": "2026-12-17T00:00:00Z"
}
```

| Field         | Rule                                                                               |
| ------------- | ---------------------------------------------------------------------------------- |
| `guild_id`    | A Discord server id (a snowflake: 17 to 20 digits), as a string.                   |
| `channel_id`  | A text or announcement channel id of that server (not a thread), as a string.      |
| `text_sha256` | 64 lower-case hex characters: the hash of the text, which Levyrail never receives. |
| `summary`     | What the approver reads: 1 to 200 characters on one line.                          |
| `account`     | Optional with one connected server, required with two or more (UUID).              |

A refused payload is `422 invalid_payload` with one of `unknown_field`, `missing_field`,
`invalid_guild`, `invalid_channel`, `invalid_text_hash`, `invalid_summary`, `invalid_account`. The
hash of the empty text is refused. The estimate is `0`.

Your agent posts with its own bot and reports the message id. Levyrail would then read that one
message back with its own verifier bot, and show `verified` only if the message is in that channel of
your connected server, has the hash of your text, was made after your token and has not been edited.
The evidence holds the message id and time, never the text.

Two things to know about the hash:

- **Which text is hashed.** Discord may strip characters from a message. The read hashes the content
  **as Discord returns it**, so your agent must hash that stored form: the `content` of the message
  object that Create Message returns. If it hashes what it sent and
  Discord changed it, the message does not match: the action ends with a `text` mismatch, never a
  false `verified`.
- **A short or guessable text can be recovered from its hash.** Levyrail stores the hash and never
  the text; do not rely on the hash as a secret for text that can be guessed.

The verifier bot needs a **member overwrite in each channel that denies it Send Messages** and the
other write permissions listed in ADR-029 §2.2; otherwise the read is not made and the receipt says
`credential_can_write`. A post made of an embed or an attachment alone cannot be verified.

## `teams.post_message` (planned)

**Planned: `POST /v1/actions` does not accept this type yet, and no Teams team can be connected
yet.** The payload below is the contract the adapter checks; the spec is
[`docs/connectors/teams-post-message.md`](../connectors/teams-post-message.md) and the decision is
ADR-030.

```json
{
  "type": "teams.post_message",
  "payload": {
    "team_id": "fbe2bf47-16c8-47cf-b4a5-4b9b187c508b",
    "channel_id": "19:4a95f7d8db4c4e7fae857bcebe0623e6@thread.tacv2",
    "body_type": "text",
    "text_sha256": "<sha-256 of body.content as Microsoft Graph returns it>",
    "sender_id": "8ea0e38b-efb3-4757-924a-5f94061cf8c2",
    "summary": "Weekly report announced"
  },
  "estimate": { "amount_micros": "0", "currency": "USD" },
  "expires_at": "2026-12-18T00:00:00Z"
}
```

| Field         | Rule                                                                                  |
| ------------- | ------------------------------------------------------------------------------------- |
| `team_id`     | The team's id (a GUID) of a team where Levyrail's Teams app is installed.             |
| `channel_id`  | A channel of that team, as Graph names it (`19:…@thread.tacv2`).                      |
| `body_type`   | `text` or `html`: the `body.contentType` Graph returns for the message.               |
| `text_sha256` | 64 lower-case hex characters: the hash of the content, which Levyrail never receives. |
| `sender_id`   | The Entra object id of the posting user, or the app id of the posting bot (a GUID).   |
| `summary`     | What the approver reads: 1 to 200 characters on one line.                             |
| `account`     | Optional with one connected tenant, required with two or more (UUID).                 |

A refused payload is `422 invalid_payload` with one of `unknown_field`, `missing_field`,
`invalid_team`, `invalid_channel`, `invalid_body_type`, `invalid_text_hash`, `invalid_sender`,
`invalid_summary`, `invalid_account`. The hash of the empty text is refused. The estimate is `0`.

Your agent posts with its own credential and reports the message id. Levyrail would then read that
one message back with its own read-only app, and show `verified` only if the message is a post (not a
reply) in that channel, was sent by `sender_id`, was created after your token, has the hash of your
text and has not been edited or deleted. The evidence holds the channel and message id and the time,
never the text.

**Which text is hashed.** The read hashes `body.content` exactly as Graph returns it, so your agent
must hash that form: read the message back from its own post and hash what Graph returns, with the
`body.contentType` it returns. Teams may rewrite HTML, and a message with a mention is always HTML.
A short or guessable text can be recovered from its hash; do not rely on the hash as a secret.
Cards, attachments and reactions are not checked, and a message with no text cannot be planned.

## `bluesky.publish_post` (planned)

**Planned: `POST /v1/actions` does not accept this type yet, and no Bluesky account can be connected
yet.** The payload below is the contract the adapter checks; the spec is
[`docs/connectors/bluesky.md`](../connectors/bluesky.md).

```json
{
  "type": "bluesky.publish_post",
  "payload": {
    "did": "did:plc:abcdefghijklmnopqrstuvwx",
    "text_sha256": "<sha-256 of record.text as the PDS returns it>",
    "summary": "Weekly report announced"
  },
  "estimate": { "amount_micros": "0", "currency": "USD" },
  "expires_at": "2026-12-18T00:00:00Z"
}
```

| Field         | Rule                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------ |
| `did`         | The connected account's DID: `did:plc:` and 24 base32 characters, or a hostname `did:web`. |
| `text_sha256` | 64 lower-case hex characters: the hash of the post text, which Levyrail never receives.    |
| `summary`     | What the approver reads: 1 to 200 characters on one line.                                  |
| `account`     | Optional with one connected account, required with two or more (UUID).                     |

A refused payload is `422 invalid_payload` with one of `unknown_field`, `missing_field`,
`invalid_did`, `invalid_text_hash`, `invalid_summary`, `invalid_account`. The hash of the empty text
is refused. The estimate is `0`.

Your agent posts with its own credential and reports the post's AT URI
(`at://{did}/app.bsky.feed.post/{rkey}`). Levyrail holds no Bluesky credential: it would read the
record from the account's own server and Bluesky's index (both public), and show `verified` only if
both return the same post of that DID, first indexed after your token, with the hash of your text.
The time is Bluesky's `indexedAt`, never the post's own `createdAt`. The evidence holds the AT URI
and the time, never the text. A post cannot be edited, so a changed text is a new post.

**Which text is hashed.** The read hashes `record.text` exactly as the account's server returns it
(UTF-8, no normalisation). A short or guessable text can be recovered from its hash; do not rely on
the hash as a secret. A post with images or links is verified on its text only.

## WooCommerce: `woocommerce.create_product` and `woocommerce.refund_order` (planned)

**Planned: `POST /v1/actions` accepts both types, but no WooCommerce store can be connected yet (the
connect routes of ADR-011c are not built), so Levyrail cannot read a store and these actions cannot
reach `verified` yet.** The payloads below are the contract the adapters check; the spec is
[`docs/connectors/woocommerce.md`](../connectors/woocommerce.md) and the decision is ADR-011c.

A WooCommerce store is a self-hosted WordPress site, so an org connects **one account per store**,
and `store` picks it. `store` is the store's **host name**: lower case, at most 200 characters, at
least two labels, no scheme, port, path, user info or IP address; an international name is given in
punycode (`xn--…`). The store is always reached as `https://<store>`. Your read-only key only ever
goes to the store of your connected account: a `store` that is not your account's, or an `account`
that is not that store's, will be refused at propose (`422 invalid_payload`, `account_mismatch`) and
again when the read is made, and then nothing is sent.

### `woocommerce.create_product`

```json
{
  "type": "woocommerce.create_product",
  "payload": {
    "store": "shop.example.com",
    "slug": "linen-shirt-blue",
    "name": "Linen shirt, blue",
    "status": "publish"
  },
  "estimate": { "amount_micros": "0", "currency": "EUR" },
  "expires_at": "2026-12-20T00:00:00Z"
}
```

| Field     | Rule                                                                                  |
| --------- | ------------------------------------------------------------------------------------- |
| `store`   | The store's host name, as above.                                                      |
| `slug`    | 1 to 200 characters: lower-case letters and digits in words joined by single hyphens. |
| `name`    | 1 to 255 characters on one line, no leading or trailing space, no `&`, `<` or `>`.    |
| `status`  | `publish` or `draft`.                                                                 |
| `account` | Optional. Your connected WooCommerce account for that store (UUID).                   |

A refused payload is `422 invalid_payload` with one of `unknown_field`, `missing_field`,
`invalid_store`, `invalid_slug`, `invalid_name`, `invalid_status`, `invalid_account`. The estimate
is `0`. A name with `&`, `<` or `>` or an outer space is refused because WordPress may store it
differently, and it could then never match.

Your agent creates the product with its own WooCommerce key. Levyrail reads the store's products by
the approved slug and shows `verified` only if exactly one product has that slug, with the approved
name and status, made after your token by the store's clock (below), and no other action used it.
Two products with the slug are `unknown` (WordPress does not keep slugs unique among drafts); if
WordPress gave your product another slug (`-2`), it is not found. The description, price, images and
categories are not checked. A product's creation date can be changed by an administrator or by your
agent's own key, so `verified` means "a product with this slug, name and status exists, dated after
the token", not proof that this action made it; the receipt says that the date is the store's own
and can be changed there.

### `woocommerce.refund_order`

```json
{
  "type": "woocommerce.refund_order",
  "payload": {
    "store": "shop.example.com",
    "order_id": "1042",
    "amount": { "amount_micros": "25500000", "currency": "EUR" },
    "reason": "Customer returned the item"
  },
  "estimate": { "amount_micros": "0", "currency": "EUR" },
  "expires_at": "2026-12-20T00:00:00Z"
}
```

| Field      | Rule                                                                  |
| ---------- | --------------------------------------------------------------------- |
| `store`    | The store's host name, as above.                                      |
| `order_id` | Plain digits, no leading zero, at most 20.                            |
| `amount`   | As for Stripe: a whole minor unit of a known currency, never rounded. |
| `reason`   | What the approver reads: 1 to 200 characters on one line.             |
| `account`  | Optional. Your connected WooCommerce account for that store (UUID).   |

A refused payload is `422 invalid_payload` with one of `unknown_field`, `missing_field`,
`invalid_store`, `invalid_order`, `invalid_amount`, `invalid_currency`, `invalid_reason`,
`invalid_account`. The estimate is `0`: a refund is your customer's money, not a cost. `reason` is
for the approver only; it is not compared with the store's refund reason and never in the evidence.

Your agent refunds with its own key and reports the refund id (plain digits). Levyrail reads the
order's currency, then that refund of that order (without an id, the order's refunds, where exactly
one made after your token with the approved amount must exist), and shows `verified` only if the
currency and the amount match to the micro-unit, the refund was made after your token, WooCommerce
asked the payment gateway to refund (`refunded_payment`; a refund only noted in the store is a
`mismatch`), and no other action used it. Two possible refunds are `unknown`, never a pass. Whether
a reported id that is a refund of another order is caught (`unknown`, `reported_not_in_payment`) is
still to check on a live store (issue #1700); an id that is not plain digits without a leading zero
is `unknown` (`malformed`). A person who refunds the order by hand through the gateway after your
token, for the approved amount, also passes: `verified` is not proof that your agent made the
refund. The receipt says "WooCommerce recorded a gateway refund", never that the customer was paid:
a gateway plugin can report success without moving money.

### Time on a self-hosted store

The store's clock is not trusted, and its times are whole seconds. Each read also takes the store's
`Date` header: a `Date` that is missing, unreadable or more than 5 seconds from Levyrail's clock is
`unknown` / `clock_skew`, and otherwise the object's time is corrected by that offset and compared
with your token with a 2-second window. An object made within about 2 seconds of the token is
`unknown` (`same_second_as_token`), not a pass, so let your agent act a few seconds after it gets
the token. An object provably older than the token is a `mismatch` (`object_older_than_token`).

The evidence holds the object (`<store>/product/<id>` or `<store>/refund/<id>`), its time, the
product status or `gateway` / `manual` for a refund, and for a refund the amount and currency; never
a name, slug, reason, e-mail or address. The store runs code Levyrail does not control (a plugin can
change what its API returns), so the receipt names the store whose server answered.
