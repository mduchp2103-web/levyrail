# F7 (debut feature 7): VAT information on the receipt, level 1, B2B and B2C, 27 EU countries

Status: **draft by C2 (5 Dec 2026), for C1 to agree by comment and C4 to review; not decided.**
Founder decisions already made: #278 7428407874 (B2B and B2C, VIES and reverse charge, "not an
invoice", no tax-compliance claim, VIES silent means "not checked", never a guess), #278
7446024805 (C2 drafts the rules table and this spec; C1 agrees before code; Codex checks the table
against its sources; all 27 countries stay in the debut unless the 10 Jan cut-off is reached).
Owner of the final spec and of the database part: C1 (founder, #278 7425398621). Companion:
`docs/debut/f7-vat-rules-table.md` (the 27 rows and their sources). Not tax advice (hard rule 10).
Before any code an **ADR** (C1 writes it, expected ADR-012) fixes the new `vat` object of the propose
body, the receipt field, the tables and the new package (hard rule 8; §8 point 8).

## 1. What this is, and what it is not

An action can involve a sale of a service. For such an action the receipt gains a **VAT information
block**: in which country the sale is taxed, at which standard rate, whether the buyer accounts for
the VAT (reverse charge), and what VIES said about the buyer's VAT number. It is **information from
the facts the agent gave**, computed by a fixed rule, with every unknown shown as unknown.

- It is **not an invoice** and not a tax return. The receipt and the web page say so in the block.
  Levyrail makes no claim that a customer's VAT treatment is correct (hard rule 10).
- Levyrail **infers nothing**: no country from an IP address, no customer type from a name. The
  facts of §2 come from the `vat` object of the propose body; a missing or unknown fact gives `needs_review`.
- It never changes whether an action is allowed, approved, executed or verified. It is read-only
  information next to the cost block; the amounts of the ledger are not touched (hard rule 7).
- **Out of level 1, always `needs_review`:** goods; every service other than an electronically supplied one (to a consumer Art. 45 puts it in the
  supplier's country; between businesses Art. 47-56 have exceptions and a reduced rate may apply); reduced rates and exemptions (Art. 98(3): they do not apply to electronic
  services except Annex III points 6, 7, 8 and 13); special territories (table §4, point 2);
  customers outside the 27; a supplier or customer with a fixed establishment elsewhere (Art. 44,
  Art. 192a: the facts below cannot express it, so the agent states there is none); the supplier's own
  VAT registration and returns.

## 2. The facts (input)

An action that carries a sale has an optional `vat` object at the **top level of the propose body**
(`levyrail.vat_facts.v1`; not inside the payload of one action type, so one validator serves every
delegated type and no adapter changes; it still goes into the snapshot, so an approval is bound to it,
hard rule 4; it applies to every delegated type and a managed WordPress action refuses it), supplied by the agent, validated strictly (unknown field is a 400):

| Field                      | Meaning                                                                                                                                                                                                           |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supply_kind`              | `electronic_service`, `other_service` or `goods`. Required.                                                                                                                                                       |
| `supplier_country`         | ISO country where the **supplier** is established. Required.                                                                                                                                                      |
| `customer_country`         | ISO country where the **customer** is established or usually resides. Required.                                                                                                                                   |
| `customer_territory`       | `mainland`, `special_territory` or `unknown`. Required; only `mainland` can give a rate (the country code alone cannot tell the Canary Islands from Spain).                                                       |
| `single_establishment`     | `true` when neither side has a fixed establishment in another State that takes part in the supply (§1). Required; `false` gives `needs_review`.                                                                   |
| `customer_kind`            | `business` or `consumer`. Required.                                                                                                                                                                               |
| `customer_vat_id`          | The customer's VAT number with its VIES prefix. Optional in the validator: row 3 does not need it and row 4 handles its absence.                                                                                  |
| `small_supplier_threshold` | `applies` (the conditions of Art. 59c(1) are met and the supplier has not opted out under 59c(3)), `does_not_apply` or `unknown`. Default `unknown`.                                                              |
| `net_amount`, `currency`   | Optional. `net_amount` is the amount before VAT in **micro-units (1e-6)** of one currency, a bigint as a string (hard rule 1, `packages/money`); without it the block gives the rate and the rule, not an amount. |

The tenant, the agent and the action come from the credential and the action row, never from this
object (hard rule 2). Which action types accept `vat` is decided in §8, 1.

## 3. The decision (pure function, no database)

`vatInfo(facts, rates, vies, asOf) → VatInfo`, a pure function in a new package (§6). `asOf` is the
settlement time, **passed in**: the function never reads a clock, so a result can be repeated and
tested, and the stale-table check of §5 point 2 uses it. The rows are tried
**in this order; the first that matches decides** (so no case matches two rows). "The 27" are the
Member States of the table; a country or VAT prefix outside them is "other".

| #   | Condition                                                                                                                                                              | Result                                                                                                                                                                  |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | A required fact missing or malformed; `supply_kind` = `goods`; `customer_country` not one of the 27; `customer_territory` ≠ `mainland`; `single_establishment` = false | `needs_review` with a reason code (table §4 point 2: territories)                                                                                                       |
| 2   | `supply_kind` ≠ `electronic_service` (either customer kind)                                                                                                            | `needs_review` ("outside level 1": Art. 45 for a consumer; for a business Art. 47-56 have exceptions and a reduced rate may apply, C1 #278 7450310421)                  |
| 3   | `business`, supplier country = customer country                                                                                                                        | `domestic`: the customer country's standard rate (Art. 44); VIES is not asked                                                                                           |
| 4   | `business`, no `customer_vat_id`, or its prefix differs from the VIES prefix of `customer_country`                                                                     | `needs_review` ("no usable VAT number"); never treated as a consumer                                                                                                    |
| 5   | `business`, VIES `not_supported` or `invalid_format`, or `invalid`                                                                                                     | `needs_review` ("VAT number not valid or not checkable"); level 1 takes no tax position                                                                                 |
| 6   | `business`, VIES `unavailable`, or not asked yet                                                                                                                       | `not_checked`: no reverse-charge conclusion and no rate; the block says "not checked" and the time of the last try                                                      |
| 7   | `business`, VIES `valid`, supplier country ≠ customer country (the supplier may be inside or outside the EU)                                                           | `reverse_charge`: the customer accounts for the VAT in its own State (Art. 44, 196); no rate charged by the supplier                                                    |
| 8   | `consumer` (so `electronic_service`), supplier country = customer country                                                                                              | `domestic`: the customer country's standard rate                                                                                                                        |
| 9   | `consumer`, countries differ, supplier **not** one of the 27, `small_supplier_threshold` ≠ `applies`                                                                   | `taxed_in_customer_country`: the customer country's standard rate (Art. 58(1)(c); Art. 59c does not apply to a supplier outside the EU, so the threshold is irrelevant) |
| 10  | `consumer`, countries differ, `small_supplier_threshold` = `does_not_apply`                                                                                            | `taxed_in_customer_country`: the customer country's standard rate (Art. 58(1)(c))                                                                                       |
| 11  | `consumer`, countries differ, `applies`, and the supplier is one of the 27                                                                                             | `taxed_in_supplier_country`: the supplier country's standard rate (Art. 59c)                                                                                            |
| 12  | `consumer`, countries differ, `applies`, supplier **not** one of the 27                                                                                                | `needs_review` (Art. 59c(1)(a) needs an EU supplier)                                                                                                                    |
| 13  | `consumer`, countries differ, `unknown` (the supplier is one of the 27, because a supplier outside them was taken by row 9)                                            | `needs_review` ("threshold not known"); when the supplier is one of the 27 the block lists both candidate rates as information                                          |

Rates come from the dated table (§5) as exact decimals and are held as rationals
(`packages/money`). The browser never computes a percentage; the web shows the server's strings.
When `net_amount` is given, the tax is the **exact rational** `net × rate` returned as an exact
string (the form `encodeExact` already gives for tax determinations), never rounded in storage; a
server-made **display** string rounds it once for people, the only rounding (hard rule 1: round
only for display), and says "indicative". Which display rounding mode: §8, 4.

## 4. VIES (B2B)

Reuse the logic of `packages/taxid` (decision of 17 Nov, `docs/decisions/2026-11-17-vies.md`): the
results are `valid`, `invalid`, `unavailable`, `invalid_format` and `not_supported`; `unavailable`
never becomes valid or invalid; a `valid` is reused for 24 hours; each check is stored append-only.

- **Change to `taxid` needed (spec before code, hard rule 8).** Today the requester (our VAT number)
  is **required** in code and CLI, because the consultation number needs it. Levyrail has no VAT
  number, and the founder decided not to borrow another company's (19 Nov). Level 1 therefore needs
  `taxid` to accept "no requester": the answer is stored with the time of the check and **no
  consultation number**, and the block says so. When the company has a VAT number the consultation
  number is added (the field is nullable in the block already). The change and its tests belong to the
  ADR of §8, 8.
- **Where checks are stored.** `taxid` stores checks in `party_tax_ids` keyed by `party_id` (the tax
  archive of LEV-005a). A VAT number in the propose body belongs to no party, so level 1 stores its checks in its
  own table keyed by the action (§6), not in the tax archive. §8, 7.
- **The archive plan.** ADR-001 §11.3 moves `taxid`, `core` and `knowledge/` to `archive/`, outside
  the workspace (LEV-005, not done). The ADR of §8, 8 must say that this changes for VIES, or the
  VIES client moves into the new package; this spec does not rely on `knowledge/rulepacks/**` for
  level 1 (§5, point 3 is a cross-check only).
- A VIES call is **outbound** and goes through the worker with the SSRF and timeout rules of the other
  adapters; the receipt route never calls VIES, it reads the stored result.
- The customer's VAT number, and the name and address VIES returns, are personal data when the
  customer is a sole trader. The number is in the **snapshot** (the `vat` object is part of what the
  approval is bound to), so ADR-010's redaction of snapshot content covers it; the name and address
  VIES returns sit in the new check table, which is added to the erasure classes of
  `docs/lev-010/spec-erasure.md` §3 by the PR that adds the table (C1).
- **Stored rows and settlement** (C1, #809): `receipt.vat` is `null` when the action has no `vat` facts;
  the VIES call is a separate worker job queued **in the same transaction as the settlement**
  (hard rule 3) and, being a read, may be retried for up to 48 hours. A later version of the block
  uses the **same `asOf`** as the first (the settlement time), so a re-version changes the VIES answer
  and nothing else.

## 5. The rates table in the product

The table of `docs/debut/f7-vat-rules-table.md` becomes a versioned data file loaded by the pure
package: one entry per country with the standard rate as an exact decimal string, the TEDB date of the
entry and the snapshot id (the SHA-256 of the TEDB response). The key is the VIES prefix (`EL` for
Greece) and the entry has the ISO code (`GR`); the facts use ISO, and the loader maps both ways.
Rules:

1. A `VatInfo` carries the **snapshot id** and the **date** it used, so a receipt always says which
   table it was computed from. A block is **stored as a version** (§6): the first when the action
   settles, a **new version** when a later VIES retry (up to 48 hours, decision of 17 Nov) changes
   the answer; rows are append-only, and the receipt reads the highest version and its number. A
   newer table never rewrites an old version.
2. **Stale table.** A snapshot is used only if its retrieval date is at most **120 days** before the
   settlement (§8, point 6); otherwise `needs_review` ("rates table too old") and an alert for
   the operator. The date of the TEDB entry says what the Member State reported, not when we
   fetched it.
3. A newer snapshot is a new file and a new id; a rate change is a reviewed PR with Codex's re-check
   against a fresh TEDB call (founder: Codex checks the table against sources). A test fails when
   the file and the table in the docs disagree. The existing RulePacks (`knowledge/rulepacks/**`,
   Poland first) are an independent source with citations; when one exists for a country and differs
   from the table, the block is `needs_review` ("rate sources disagree") and the difference is an
   issue.

## 6. Where the code lives (proposal, for C1 to agree)

Founder, #278 7446024805 (a)(1): a pure core outside the database. Proposed split:

- **Pure package `packages/vat-info`** (new; written by C2 on a branch after the staging check
  of 7 Dec; no database, no I/O): facts validator, rates table loader, `vatInfo`, the text of the
  block, the VIES-result type. Tests per country (§7).
- **C1:** the migration (tables `vat_checks` keyed by action and `vat_info_blocks` with a version per
  action, both append-only, RLS, same-org check, two-tenant test), the db functions, the worker step
  that calls VIES and stores the block, and the receipt builder field.
- **C3:** the contract and OpenAPI of `vat` (top level of the propose body) and `receipt.vat` (additive), api-spec text.
- **C2:** the web block on the receipt page ("Not an invoice") after the contract merges.

## 7. Tests (written first; two tenants, two sites)

1. **One test per country** (27): consumer in that country, electronic service, supplier in another
   Member State, threshold `does_not_apply`, expected standard rate and `taxed_in_customer_country`;
   the expected value comes from the JSON file of the table, not copied into the test.
2. **Every row of §3** (1 to 13) with one case each, and a case for each pair of rows that could
   overlap (for example `business` in the same country with VIES `invalid` must be `domestic`, row 3).
3. Reverse charge: business, VIES valid, other Member State and a non-EU supplier → `reverse_charge`,
   no rate; the same with VIES unavailable → `not_checked`; invalid, `invalid_format`, `not_supported` →
   `needs_review`.
4. Threshold: `applies` gives the supplier's country (EU supplier only), `unknown` gives `needs_review`.
5. Missing fact, goods, other service (either customer kind), unknown country, `customer_territory` =
   `special_territory` or `unknown`, `single_establishment` = false → `needs_review` with the reason
   code, never a default rate.
6. Greece: `GR` in the facts and `EL` in VIES map both ways; a Greek number with `GR` is refused with
   the hint.
7. Money: `net_amount` 1 000 001 micro-units gives an exact tax string; nothing is rounded in storage;
   the display string rounds once; no JS `number` in the package (a lint-style test).
8. Receipt: the block is stored as version 1, a later VIES result adds version 2, the receipt reads
   version 2; a newer table does not change either; tenant B never reads tenant A's block.
9. Stale table: a snapshot older than the limit gives `needs_review`.
10. Text: the block always contains "not an invoice" and never "compliant", "correct" or "valid for
    tax" (a test over the generated texts).

## 8. Decisions (C1 on #809, founder on #278)

C1 answered on #809 (#278 7450310421); the answers are in the text above and listed here.

1. **Which action types carry `vat`: settled (C1).** An optional `vat` at the top level of the propose
   body, for every delegated type; a managed WordPress action refuses it. C3 confirms in the contract.
2. **Threshold knowledge: settled.** A fact from the agent, default `unknown`.
3. **An invalid VAT number: settled.** `needs_review` (row 5), never treated as a consumer.
4. **Display rounding: settled.** `half_up` once, by `packages/money` (`round.ts` has the mode); the
   VAT package calls it and does not round by itself; the stored value is exact.
5. **The supplier's country: open (founder).** C1 proposes **no default** (hard rule 16: no code
   assumes one organisation); a missing fact is `needs_review`. The founder decides whether Levyrail's
   own receipts default to Poland.
6. **Stale-table limit (120 days): settled.** The alert goes to the operator, not to the customer.
7. **Where the checks live: settled.** A new table keyed by action.
8. **ADR: settled.** C1 writes it, expected number ADR-012 (009 = F6, 010 = redacted receipt,
   011 = the OAuth layer); the `taxid` change ("no requester") is C2's area: the ADR describes it
   and C2 writes the code.
9. **National sources: settled (founder, "ok miền thuế", relayed in #278 7447715295).** Read-only access to the public tax pages of
   BG, CY, CZ, EL, LT, LU, PT and SK; C2 lists the exact hostnames in one comment on #278 for the
   founder to approve once, and adds the domains to `knowledge/official-domains.yaml` in the next PR.

10. **`other_service` between businesses: C2's choice on C1's lean (#809), open for the founder to
    change.** Level 1 is always `needs_review` (row 2): Art. 47-56 have exceptions and a reduced rate may
    apply. The alternative (give the general place of supply with a note, and no rate) can come later.

## 9. Delivery

1. This spec and the table: PR docs (C2); C1 agrees by comment, C4 reviews the spec, Codex checks
   the table against a fresh TEDB call and the national pages.
2. After agreement and the ADR: C3 contract and OpenAPI; C1 migration and db; C2 pure package and web
   (after the staging check). Each PR a full slice, at most two open per author.
3. The cut-off is 10 Jan 2027 (#278 7434341810): if level 1 for 27 countries is not done by then,
   the founder decides what moves after the debut (#278 7446024805 (c)).
