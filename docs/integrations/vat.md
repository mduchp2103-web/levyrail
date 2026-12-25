# VAT information on a receipt

> **Status: partly implemented, not live.** The database, worker and receipt parts are on `main`
> (spec §4.13), but `POST /v1/actions` does not yet pass `vat` on: today a delegated proposal that
> carries it is accepted and the object is ignored, so every receipt shows `vat: null`. Do not rely
> on it. This page changes to "live" once a production receipt shows the block.

When an action carries a sale, you can tell Levyrail the facts of that sale and the receipt will
show, as **information**, which VAT rule row applies and what the tax would be at the rate in a
dated table. Level 1 only: electronic services, the 27 EU Member States, standard rates.

**It is not an invoice and not a tax position.** Every block says `note: "not_an_invoice"`. It
never changes the policy, the approval, the execution, the verification or the cost, and Levyrail
makes no tax or compliance claim.

## Send the facts

An optional top-level `vat` object in the propose body (`POST /v1/actions`), for **delegated** proposals only (a generic type such as `http.request` with `execution_mode: "managed"` is `403 execution_mode_not_allowed`, and a managed CMS body is closed and refuses the field with `400 validation_failed`). It is closed: an
unknown field is `400 validation_failed`.

```json
{
  "type": "http.request",
  "payload": {
    "method": "POST",
    "url": "https://shop.example.com/orders",
    "summary": "Order 1234"
  },
  "estimate": { "amount_micros": "0", "currency": "USD" },
  "expires_at": "2026-12-12T00:00:00Z",
  "vat": {
    "supply_kind": "electronic_service",
    "supplier_country": "PL",
    "customer_country": "DE",
    "customer_territory": "mainland",
    "single_establishment": true,
    "customer_kind": "consumer",
    "small_supplier_threshold": "does_not_apply",
    "net_amount": "100000000",
    "currency": "EUR"
  }
}
```

| Field                                  | Values                                                                                            |
| -------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `supply_kind`                          | `electronic_service`, `other_service`, `goods`                                                    |
| `supplier_country`, `customer_country` | Two capital letters.                                                                              |
| `customer_territory`                   | `mainland`, `special_territory`, `unknown`                                                        |
| `single_establishment`                 | Boolean. `false` (a fixed establishment elsewhere takes part in the supply) gives `needs_review`. |
| `customer_kind`                        | `business`, `consumer`                                                                            |
| `customer_vat_id`                      | Optional, with its VIES country prefix.                                                           |
| `small_supplier_threshold`             | `applies`, `does_not_apply`, `unknown` (default `unknown`).                                       |
| `net_amount` and `currency`            | Both or neither. The amount is in micro-units, an integer **string**, never a JSON number.        |

`expires_at` must be after now and at most 7 days ahead: put your own date in place of the
example's. `estimate` is in a currency your org has a budget in (else `422 budget_unavailable`);
`vat.currency` does not depend on it.

Who you are (tenant, agent, action) comes from your key, never from this object. Once the route
passes `vat` on (see the status above), it becomes part of the approved snapshot, so a changed fact
is another approval. An action
without `vat` keeps the snapshot hash it always had.

## Read the receipt

`receipt.vat` has three shapes, and an older receipt has none (read absent as `null`):

- `null`: the action has no facts, never executed, or the org's content was erased.
- `{ "status": "pending" }`: settled, the information block is not made yet. A pending result is
  never shown as a result; show "being worked out", not a rate.
- A block, the latest version: `outcome` (`domestic`, `reverse_charge`,
  `taxed_in_customer_country`, `taxed_in_supplier_country`, `not_checked`, `needs_review`),
  `version`, `reason`, `rule_row` (1 to 13), `taxed_in`, `rate`, `candidate_rates` (row 13 only),
  `net_amount`, `currency`, `tax_exact`, `tax_display`, `vies`, `rates_table`, `as_of`, `note`.

Client rules:

- `tax_exact` is the tax in micro-units of `currency`, exact and never rounded in storage: a
  canonical non-negative string such as `"230000.23"` or `"7/3"`. Never read it as a number.
  `tax_display` is rounded once, for people; **never parse it**.
- `rate` is an exact decimal string or `null`. `vies` is `null` when VIES was not asked, else
  `result`, `checked_at` and `consultation_number`.
- `reason`, `vies.result` and `note` are open sets: show a value you do not know as "see the
  dashboard".
- `needs_review` is a real answer, not an error: for example the facts name a second establishment,
  or the rates table is older than 120 days at `as_of`. Show it as "needs a person's review".

## Where to read more

- The contract: [spec §4.13](../api-spec-v1.md) and the OpenAPI schemas `ReceiptVat` and
  `VatFacts`.
- The decision: `docs/adr/ADR-012`.
- The base flow this builds on: the [quickstart](quickstart.md).
