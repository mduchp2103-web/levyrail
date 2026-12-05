# Verified connectors

A connector gives an action type a typed payload and a **verification**: after your agent reports
the result, Levyrail reads the effect back from the provider with a **read-only** key you connected,
and the receipt says `verified` only when the provider confirms it. Levyrail never executes these
actions and never holds a key that can write: your agent does the write with its own credential
(`delegated` mode, see the quickstart).

Design: `docs/debut/f1-connectors-spec.md`. This page is the public contract of the payloads.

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
| Stripe says `pending`                                      | pending, not passed                                                             |
| The id your agent reported is a refund of ANOTHER payment  | `mismatch`, `wrong_parent` (Stripe only: Shopify has no lookup by refund id)    |
| The id your agent reported is not a refund of this payment | `reported_not_in_payment`; nothing is concluded                                 |
| A refund stamped in the same second as the token           | `same_second_as_token`; nothing is concluded (Stripe and Shopify stamp seconds) |
| No read-only key connected, Stripe unreachable, a cut list | `no_credential` / `provider_unavailable` / `read_failed`; nothing is concluded  |

A contradiction is shown plainly, never softened into a pass, and nothing is resent. The stored
evidence is ids, statuses, amounts and times only: no card, no customer name, no message body.

If your agent never reported an id (it crashed after the call), Levyrail looks for one refund of the
payment, with the same amount and currency, made after the token: the evidence then says
`matched_by: "search"` (a person may have made it by hand). Two such refunds are `ambiguous` and
conclude nothing.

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
propose (`422`, code `account_mismatch`) and again when the read is made, and then nothing is sent.

Levyrail reads the order's refunds and shows `verified` only if the refund belongs to that order,
every refund transaction succeeded, the transactions add up to the amount and currency, and it was
created after your token (by the second; the token's own second proves nothing), and no other action already used it. The table above
applies unchanged; Shopify's `pending` is pending; `failure` and `error` are a `mismatch`.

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
