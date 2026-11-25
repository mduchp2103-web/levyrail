# ADR-004 — Cost values on the receipt and versioned prices

- Status: **Accepted** (Brief 28 A5)
- Date: 2026-11-25
- Ticket: LEV-004 · F-IDs: F01, F03
- Amends: ADR-001 §4 (adds `price_versions`), `docs/lev-002/api-spec.md` §4 (generation line)

## Context

Blueprint §5.2 and CLAUDE.md rule 7 keep estimated, reserved, metered and reconciled cost
apart. The receipt line of api-spec §4.1 has a single `amount`, which can show only one of them.
ADR-001 §4 sketches `model_operations.price_version` but no table holding the prices.

## Decision

1. **Receipt.** A generation cost line keeps `amount` (unchanged meaning: best known value,
   `pending` while none) and adds four fields, each a money amount of api-spec §4.2:
   `estimated` (the server cap, `basis: server_cap`), `reserved`, `metered`
   (`basis: provider_usage`) and `reconciled` (`basis: provider_billing`, with `level`). A value
   that does not exist yet is `pending` (never `"0"`); a value that cannot exist for the line is
   `not_applicable`. Publish lines are unchanged.
2. **Prices.** New append-only table `price_versions` (provider, model, currency,
   `max_prompt_tokens` for the prompt-length tier — one row per tier — input and output
   micro-units per million tokens, `effective_from`, `source_url`, `checked_at`, `checked_by`), RLS-free reference data readable by `levyrail_app`, written only by the
   migration/operator role. Operations reference the version used for their cap and metering.
3. Prices enter the table from the provider's published page with source and date; none is
   written from memory. When the prompt tier is uncertain, the cap uses the most expensive tier.

## Consequences

- `ActionReceipt` in `packages/contracts` gains the four optional fields on generation lines;
  the OpenAPI document and its tests change with LEV-004.
- Existing receipts (publish lines only) are unchanged.
