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
at or after the moment your execution token was issued (an older refund of the same payment proves
nothing); and no other action of your org was already verified by that refund.

Otherwise the action stays `self_reported` with the reason visible and is **never** `verified`:

| What the read showed                                       | Receipt                                                                        |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------ |
| A different amount, currency or status, or an older refund | `mismatch`, with the failing check named                                       |
| The refund id is already the proof of another action       | `mismatch`, `object_reused`                                                    |
| Stripe says `pending`                                      | pending, not passed                                                            |
| No read-only key connected, Stripe unreachable, a cut list | `no_credential` / `provider_unavailable` / `read_failed`; nothing is concluded |

A contradiction is shown plainly, never softened into a pass, and nothing is resent. The stored
evidence is ids, statuses, amounts and times only: no card, no customer name, no message body.
