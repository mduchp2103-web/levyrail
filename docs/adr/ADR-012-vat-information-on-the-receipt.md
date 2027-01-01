# ADR-012 — VAT information on the receipt (level 1)

- Status: **Proposed** (C1, 6/12/2026; for C4 to review)
- Date: 2026-12-06
- Ticket: debut feature 7 (F7)
- Spec: `docs/debut/f7-vat-spec.md` (the rule, its 13 rows, the tests) and
  `docs/debut/f7-vat-rules-table.md` (the 27 rates and their sources), both by C2. This ADR fixes
  what hard rule 8 asks for before code: the new object of the propose body, the stored rows, the
  receipt field, the packages and the worker job. It changes no row of the rule.
- Amendment A1 (§6, off at launch): **Accepted** by the maintainer, 31/12/2026
- Amends: ADR-006 (one optional top-level field of a proposal, part of the snapshot), the receipt
  (one additive block), ADR-001 §11.3 (the archive plan of `packages/taxid`),
  `docs/decisions/2026-11-17-vies.md` (a check without a requester)
- Numbers: ADR-009 is feature 6, ADR-010 the redacted receipt, ADR-011 is reserved for the OAuth
  layer (issue #812)

## 1. Context

The founder decided (#278 7428407874, 7446024805) that a receipt can carry VAT **information** for
a sale of an electronic service, B2B and B2C, for the 27 Member States: not an invoice, no claim
that a treatment is correct, VIES silent means "not checked", never a guess (hard rule 10). The rule
is a pure function of facts the agent states. What is left to decide is where those facts enter,
what is stored, and who calls VIES.

## 2. Decision

### 2.1 The facts enter at propose and are part of the snapshot

- `POST /v1/actions` (delegated) accepts an optional top-level object `vat`
  (`levyrail.vat_facts.v1`, the fields of the spec §2), validated strictly by one validator from the
  pure package. A managed (WordPress) proposal with `vat` is refused.
- When present, `vat` is a key of the action's snapshot, so the approval is bound to it (hard rule
  4). **When absent, the key is absent**, not null: the snapshot hash of every action without VAT
  facts is exactly what it is today. A test pins this with stored hashes.
- The facts never influence policy, approval, execution, verification or cost.

### 2.2 Packages

- **`packages/vat-info`** (new, pure, written by C2, no database and no I/O): the validator, the
  dated rates snapshots, `vatInfo(facts, rates, vies, asOf)`, and the reason codes. It never reads
  a clock and never rounds; the display string comes from `packages/money` (`half_up`, once).
- **The VIES client** stays in `packages/taxid`, which therefore stays in the workspace: ADR-001
  §11.3 is amended so that `taxid` is not archived. C2 changes it to allow a check **without a
  requester** (Levyrail has no VAT number): such an answer has no consultation number and the block
  says so.
- **C1**: the migration, the db functions, the worker job and the receipt field.

### 2.3 Stored rows (one migration, C1)

Both tables are append-only, have row-level security by org, a same-org check to the action, no
direct write by a runtime role, and a two-tenant test.

1. **`vat_checks`**: one row per VIES attempt for an action: `action_id`, `org_id`, `attempt`
   (1, 2, …), `result` (`valid`, `invalid`, `unavailable`, `invalid_format`, `not_supported`),
   `checked_at`, `consultation_number` (nullable). **The name and address VIES returns are not
   stored**: the block does not use them, and not holding them is simpler than erasing them. (The
   spec §4 said they sit in this table; this ADR narrows that.) The VAT number itself is in the
   snapshot only and is not copied here.
2. **`vat_info_blocks`**: `action_id`, `version` (1, 2, … per action, unique), `org_id`, `block`
   (the `VatInfo` as JSON), `as_of`, `rates_snapshot_id`, `created_at`. The receipt reads the
   highest version. A newer rates snapshot never rewrites a row.

### 2.4 When the block is computed, and by whom

- **Settlement** is the moment the action's execution first becomes `SUCCEEDED` or `FAILED`
  (for an `UNKNOWN` action: when a person resolves it). In that same transaction, if the snapshot
  has `vat`, a job `vat.info` is queued (hard rule 3). `as_of` is the settlement time on the
  database clock and is stored with the job. An action that never executes (denied, rejected,
  expired, cancelled) gets no job and no block.
- **The worker job** loads the facts, decides from the pure package whether VIES is needed (rows
  4 to 7 only), calls VIES when it is, stores the `vat_checks` row, computes `vatInfo` and stores
  version 1. All in one transaction after the call returns; the attempt number makes a re-run of
  the job write nothing twice.
- **VIES is a read**, so it may be retried (hard rule 5 is about mutating calls). `unavailable`
  stores version 1 as `not_checked` at once and re-queues the job with back-off for up to 48 hours
  after `as_of`. A later answer that changes the result stores the next version with the **same
  `as_of`** and the same rates snapshot; an answer that changes nothing stores no version.
- The call goes to the fixed VIES host through the worker's bounded reader (time-out, size cap,
  no redirect). The API never calls VIES.
- **Stale rates table** (older than 120 days at `as_of`): the function returns `needs_review`;
  the worker writes one operator log line with a fixed code. No customer alert.

### 2.5 The receipt

One additive field `vat`:

- `null` when the action has no VAT facts or never executed;
- `{ "status": "pending" }` between settlement and version 1 (pending is never shown as a result);
- otherwise the latest block: `version`, `outcome` (`domestic`, `reverse_charge`,
  `taxed_in_customer_country`, `taxed_in_supplier_country`, `not_checked`, `needs_review`),
  `reason` (a closed code, or null), `rule_row` (1 to 13), `taxed_in` (ISO country or null),
  `rate` (exact decimal string or null), `candidate_rates` (row 13 only), `net_amount` and
  `currency` (as given, or null), `tax_exact` and `tax_display` (strings, or null),
  `vies` (`result`, `checked_at`, `consultation_number`, or null when VIES was not asked),
  `rates_table` (`snapshot_id`, `date`), `as_of`, and `note`: the fixed code `not_an_invoice`.

The words a person reads are made by the web from these codes. A test over every code's text
refuses "compliant", "correct" and "valid for tax" (spec §7, 10). The public contract and OpenAPI
are C3's.

### 2.6 Erasure (ADR-010)

The VAT number is snapshot content, so ADR-010's redaction covers it. `vat_info_blocks.block`
repeats no fact but the countries, the amount and the VIES result; it is classed as snapshot-derived
and redacted with the snapshot. `vat_checks` holds no personal data and is kept. The migration PR
adds both rows to the erasure classes.

## 3. Rejected

- **`vat` inside each type's payload.** Every adapter validates its payload strictly, so each
  would change; one top-level object needs one validator.
- **Computing the block in the receipt route.** A receipt must not change between two reads, and
  the API must not call VIES. Stored versions give both.
- **Storing checks in `party_tax_ids`.** It would pull the tax archive (LEV-005a) into the product
  path and need a party per proposal.
- **Storing what VIES says about the trader (name, address).** Not needed for the block; personal
  data for a sole trader.
- **Treating an invalid VAT number as a consumer, or `unavailable` as valid.** Both are tax
  positions or guesses.
- **A default supplier country.** No code assumes one organisation (hard rule 16); a missing fact
  is `needs_review`. The founder may still decide a default for Levyrail's own receipts (spec §8,
  5); that would be a setting of the org, not a constant.

## 4. Effect on the hard rules

1. Rule 1: `net_amount` is bigint micro-units; rates are exact decimals; the tax is an exact
   rational string; the only rounding is the display string, by `packages/money`.
2. Rule 2: the org and the action come from the credential and the row; RLS on both tables.
3. Rule 3: the job is queued in the settlement transaction; both tables are append-only.
4. Rule 4: the facts are in the snapshot hash; absent facts leave today's hashes unchanged.
5. Rule 5: only a read is retried.
6. Rule 6: the block says what VIES answered and when; `not_checked` is never shown as checked.
7. Rule 7: cost is untouched.
8. Rule 10: information from stated facts, "not an invoice", no claim of correctness.
9. Rule 16: no default country; tests use two tenants and two sites.

## 5. Delivery

1. C3: the contract of `vat` (propose body) and `receipt.vat`. C2: `packages/vat-info` and the
   `taxid` change.
2. C1: the migration with both tables and their functions; `vat` in the snapshot and the propose
   route; the job `vat.info` in the settlement paths and the worker; the receipt field. Each a
   whole slice with its tests first (spec §7).
3. C2: the web block. Codex checks the rates table against its sources.

## 6. Amendment A1 (accepted by the maintainer, 31/12/2026): off at launch

No receipt carries a VAT block at launch. Until now the propose route checked `vat` and then dropped
it, so a caller could take its facts for recorded.

- One setting of the API, **`LEVYRAIL_VAT_INFO`**, `off` (the default) or `on`. Another word stops
  the start-up. It is for the deployment, not for an organisation.
- **Off:** a proposal that carries `vat` is `400 validation_failed`, with the path `$.vat` and "VAT
  information is not available". Nothing is written, and the same key can be used again without `vat`.
  The refusal comes after the replay and the kill switch: a key that was accepted while the setting was
  on still gets its own action, so that a retry never leads to a second one.
- **On:** §2 as written: the facts go into the snapshot, and settlement queues the job.
- The setting looks at new proposals only. An action proposed while it was on keeps its facts, its
  job and its block, and a receipt that was issued never changes.
- It is switched on by hand, after the texts that describe the block are decided.

Rejected: dropping `vat` in silence (the caller is not told); a switch of the worker alone (nobody
would claim the job, so the receipt would stay `pending`).
