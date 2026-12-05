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
at or after the moment your execution token was issued, compared by the whole second as Stripe stamps
it (an older refund of the same payment proves nothing; one made earlier in the very same second
passes); and no other action of your org was already verified by that refund.

Otherwise the action stays `self_reported` with the reason visible and is **never** `verified`:

| What the read showed                                       | Receipt                                                                        |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------ |
| A different amount, currency or status, or an older refund | `mismatch`, with the failing check named                                       |
| The refund id is already the proof of another action       | `mismatch`, `object_reused`                                                    |
| Stripe says `pending`                                      | pending, not passed                                                            |
| The id your agent reported is not a refund of this payment | `reported_not_in_payment`; nothing is concluded                                |
| No read-only key connected, Stripe unreachable, a cut list | `no_credential` / `provider_unavailable` / `read_failed`; nothing is concluded |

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
created at or after your token (by the second), and no other action already used it. The table above
applies unchanged; Shopify's `pending` is pending; `failure` and `error` are a `mismatch`.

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

| Field         | Rule                                                                               |
| ------------- | ---------------------------------------------------------------------------------- |
| `channel`     | A Slack conversation id (`C…`, `G…`, `D…`), never a name such as `#general`.       |
| `text_sha256` | 64 lower-case hex characters: the hash of the text, which Levyrail never receives. |
| `summary`     | What the approver reads: 1 to 200 characters on one line.                          |
| `account`     | Optional. Your connected Slack account (UUID); the only one if absent.             |

A refused payload is `422 invalid_payload` with one of `unknown_field`, `missing_field`,
`invalid_channel`, `invalid_text_hash`, `invalid_summary`, `invalid_account`. The estimate is `0`.

Levyrail reads the channel's recent messages with your read-only token and shows `verified` only if
a message in that channel carries the hash of your text and was posted at or after your token (by the
second). The evidence holds the message id and time, never the text. Until a Slack developer account
exists this read is served by a mock, so a Slack action in the beta shows the mock's answer.
