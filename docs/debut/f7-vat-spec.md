# F7 (debut feature 7): VAT information on the receipt, level 1, B2B and B2C, 27 EU countries

Status: **draft by C2 (5 Dec 2026), for C1 to agree by comment and C4 to review; not decided.**
Founder decisions already made: #278 7428407874 (B2B and B2C, VIES and reverse charge, "not an
invoice", no tax-compliance claim, VIES silent means "not checked", never a guess), #278
7446024805 (C2 drafts the rules table and this spec; C1 agrees before code; Codex checks the table
against its sources; all 27 countries stay in the debut unless the 10 Jan cut-off is reached).
Owner of the final spec and of the database part: C1 (founder, #278 7425398621). Companion:
`docs/debut/f7-vat-rules-table.md` (the 27 rows and their sources). Not tax advice (hard rule 10).

## 1. What this is, and what it is not

An action can involve a sale of a service, for example an agent buying an API service or a
payment to a counterparty. For such an action the receipt gains a **VAT information block**: in
which country the sale is taxed, at which standard rate, whether the buyer accounts for the VAT
(reverse charge), and what VIES said about the buyer's VAT number. It is **information from the
facts the agent gave**, computed by a fixed rule, with every unknown shown as unknown.

- It is **not an invoice** and not a tax return. The receipt and the web page say so in the block.
  Levyrail makes no claim that a customer's VAT treatment is correct (hard rule 10).
- Levyrail **infers nothing**: no country from an IP address, no customer type from a name. The
  facts of §2 come from the action's payload; a fact that is missing gives `needs_review`.
- It never changes whether an action is allowed, approved, executed or verified. It is read-only
  information next to the cost block; the amounts of the ledger are not touched (hard rule 7).
- Reduced rates, exemptions, special territories (Canary Islands, Madeira, Azores, French overseas
  departments, Mount Athos), goods, cross-border distance sales and the supplier's own VAT
  registration are **out of level 1** and give `needs_review` (never a default).

## 2. The facts (input)

An action type that carries a sale has an optional `vat` object in its payload
(`levyrail.vat_facts.v1`), supplied by the agent, validated strictly (unknown field is a 400):

| Field                      | Meaning                                                                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `supplier_country`         | ISO country where the **supplier** is established (the seller of the service). Required.                                                                                       |
| `customer_country`         | ISO country where the **customer** is established or usually resides. Required.                                                                                                |
| `customer_kind`            | `business` or `consumer`. Required.                                                                                                                                            |
| `customer_vat_id`          | Required for `business` if the agent wants the B2B treatment; with its VIES prefix.                                                                                            |
| `net_amount`               | Amount before VAT as an exact value in minor units of one currency (bigint as string, hard rule 1). Optional: without it the block gives the rate and the rule, not an amount. |
| `currency`                 | ISO 4217 code of `net_amount`.                                                                                                                                                 |
| `small_supplier_threshold` | `applies`, `does_not_apply` or `unknown` (Art. 59c, EUR 10 000). Default `unknown`.                                                                                            |

The tenant, the agent and the action come from the credential and the action row, never from this
object (hard rule 2). Which action types accept `vat` is a decision for C1 and the founder (§8, 1).

## 3. The decision (pure function, no database)

`vatInfo(facts, rates, vies) → VatInfo`, a pure function in a new package (§6), with these results:

| Case                                                                                      | Result                                                                                            | Rate shown                            | Provision               |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------- | ----------------------- |
| `business`, VIES says **valid**, customer country differs from supplier country (both EU) | `reverse_charge`: the customer accounts for the VAT; place of supply is the customer's country    | none charged by the supplier          | Directive Art. 44, 196  |
| `business`, same country as supplier                                                      | `domestic`: supplier's country rate                                                               | standard rate of the supplier country | Art. 44                 |
| `business`, VIES **invalid**                                                              | `needs_review` ("VAT number invalid"): level 1 does not decide the treatment of an invalid number | none                                  | spec §8, 3              |
| `business`, VIES **unavailable** or not yet asked                                         | `not_checked`: the block shows "not checked", the rate of the B2B case is **not** applied         | none                                  | founder #278 7428407874 |
| `consumer`, countries differ, threshold `does_not_apply`                                  | `taxed_in_customer_country`                                                                       | standard rate of the customer country | Art. 58(1)(c)           |
| `consumer`, countries differ, threshold `applies`                                         | `taxed_in_supplier_country`                                                                       | standard rate of the supplier country | Art. 59c                |
| `consumer`, threshold `unknown`                                                           | `needs_review` ("threshold not known"): the block shows both candidate rates as information       | none                                  | spec §8, 2              |
| any other country (not one of the 27), or a special territory, or a missing fact          | `needs_review` with a reason code                                                                 | none                                  | §1                      |

Rates are read from the dated table (§5) as exact decimals and held as rationals
(`packages/money`); no JS `number` and **no percentage computed in the browser** (the web shows the
server's strings). The tax amount, when `net_amount` is given, is computed in `packages/money` with
one stated rounding (§8, 4) and shown as "indicative".

## 4. VIES (B2B)

Reuse `packages/taxid` (decision of 17 Nov, `docs/decisions/2026-11-17-vies.md`): four results
`valid`, `invalid`, `unavailable`, `not_supported`; unavailable never becomes valid or invalid;
a result is reused 24 hours; a check is stored as two append-only rows.

- The consultation number needs **our** VAT number as the requester. Levyrail has none, and the
  founder decided not to borrow another company's (19 Nov). Level 1 therefore shows the VIES answer
  with the time of the check and **no consultation number**, and says so. When the company has a
  VAT number, the number is added (no change of the block's shape: the field is already nullable).
- A VIES call is **outbound** and goes through the worker or an operator path with the SSRF and
  timeout rules of the other adapters; the receipt route never calls VIES (it reads the stored result).
- The customer's VAT number is personal data when the customer is a sole trader. It is stored with
  the check row, so it is in the erasure classes of `docs/lev-010/spec-erasure.md` §3 (the PR
  that adds the column adds its row).

## 5. The rates table in the product

The table of `docs/debut/f7-vat-rules-table.md` becomes a versioned data file loaded by the pure
package: one entry per country with the standard rate as an exact decimal string, the TEDB date of the
entry and the snapshot id (the SHA-256 of the TEDB response). Rules:

1. A `VatInfo` carries the **snapshot id** and the **date** it used, so a receipt always says which
   table it was computed from. Recomputing an old receipt with a newer table never changes it:
   the block is **stored at the time the action settles** (append-only, like the other receipt
   evidence) and the receipt reads the stored block.
2. A newer snapshot is a new file and a new id; a rate change is a reviewed PR with Codex's
   re-check against a fresh TEDB call (founder: Codex checks the table against sources). A test fails
   when the file and the table in the docs disagree.
3. The existing RulePacks (`knowledge/rulepacks/**`, Poland first) are a second, independent
   source with citations; level 1 does **not** replace them. When both exist for a country and
   differ, the block is `needs_review` ("rate sources disagree"), and the difference is an issue.

## 6. Where the code lives (proposal, for C1 to agree)

Founder, #278 7446024805 (a)(1): a pure core outside the database. Proposed split:

- **Pure package `packages/vat-info`** (new; written by C2 on a branch after the staging check
  of 7 Dec; no database, no I/O): facts validator, rates table loader, `vatInfo`, the text of the
  block. Tests per country (§7).
- **C1:** the migration (a table for the stored block and its one-row-per-action rule, RLS, same-org
  check), the db functions, the worker step that calls VIES and stores the block at settlement, and
  the receipt builder field.
- **C3:** the contract and OpenAPI of `vat` (payload) and `receipt.vat` (additive), api-spec text.
- **C2:** the web block on the receipt page ("Not an invoice") after the contract merges.

## 7. Tests (written first; two tenants, two sites)

1. **One test per country** (27): consumer in that country, supplier in another Member State,
   threshold `does_not_apply`, expected standard rate and `taxed_in_customer_country`; the expected
   value comes from the JSON file of the table, not copied into the test.
2. Reverse charge: business, VIES valid, other Member State → `reverse_charge`, no rate; the same
   with VIES unavailable → `not_checked`; invalid → `needs_review`.
3. Threshold: `applies` gives the supplier's country, `unknown` gives `needs_review`.
4. Missing fact, unknown country, special territory (Canary Islands customer) → `needs_review`
   with the reason code, never a default rate.
5. Greece: `GR` in the facts and `EL` in VIES map both ways; a Greek number with `GR` is refused
   with the hint.
6. Money: a net amount of `1 000 001` minor units is exact; the tax is computed once, rounding as
   in §8, 4; no JS `number` anywhere (a lint-style test over the package).
7. Receipt: the block is stored once and read; a newer table does not change an old receipt;
   tenant B never reads tenant A's block (two tenants).
8. Text: the block always contains "not an invoice" and never "compliant", "correct" or
   "valid for tax" (a test over the generated texts).

## 8. Open decisions (for the founder and C1)

1. **Which action types carry `vat`.** The sale in an `x402.payment` (LEV-020), in a Stripe or
   Shopify refund, or in a generic `http.request` payload? The block needs a sale; a refund is a
   reversal of one. C1 and the founder decide before code.
2. **Threshold knowledge.** Levyrail cannot know the customer's total of B2C supplies to other
   Member States. Level 1 takes it as a fact from the agent (`unknown` by default), or the founder
   decides the debut uses "the threshold is exceeded" (Art. 58 always applies) with a note.
3. **An invalid VAT number.** This draft says `needs_review`. The alternative is to treat the
   customer as a consumer; that is a tax position, so it is left to a person.
4. **Rounding of the indicative tax.** Proposed: `half_up` at the minor unit of the currency, once,
   on the net amount, in `packages/money`; stated on the block. Needs C1's and C4's check.
5. **The supplier's country** is a fact of the action. Is a default for the operator's own
   country (Poland) wanted for Levyrail's own receipts, or none? The founder decides.
6. **National sources.** Approval to add the missing official domains to
   `knowledge/official-domains.yaml` and to allow the fetch hosts, to complete the second source of
   every row (table §4, point 1).
7. **Special territories** (table §4, point 2) stay `needs_review` in level 1; confirm.

## 9. Delivery

1. This spec and the table: PR docs (C2); C1 agrees by comment, C4 reviews the spec, Codex checks
   the table against a fresh TEDB call and the national pages.
2. After agreement: C3 contract and OpenAPI; C1 migration and db; C2 pure package and web (after the
   staging check of 7 Dec). Each PR a full slice, at most two open per author.
3. The cut-off is 10 Jan 2027 (#278 7434341810): if level 1 for 27 countries is not done by then,
   the founder decides what moves after the debut (#278 7446024805 (c)).
