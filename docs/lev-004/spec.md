# LEV-004 — Model gateway, budget and cost on the receipt (spec)

- Status: **Agreed for implementation** (Brief 28 A5). Code that deviates changes this file first.
- Sources: blueprint §3 step 2, §5.2, §7 (S7-04 budget race, S7-09 expiry with reservation,
  S7-10 late/duplicate/over-cap usage), F03; ADR-001 §4, §9, §12; ADR-004 (receipt cost values);
  `docs/lev-002/api-spec.md` §4.
- Not in this spec: billing (LEV-011), per-customer quotas (LEV-008), dashboard screens.

## 1. Model gateway

- **Provider and model.** Anthropic API, **one model**, **one price table**, **one currency**
  (founder decision, ADR-001 §12). The model id is configuration
  (`LEVYRAIL_MODEL_ID`), never a code constant; the gateway refuses any other model.
- **API key.** `ANTHROPIC_API_KEY` from the environment, read only by the worker/API process
  that calls the model; never logged, never returned, never stored in the database.
- **Package.** `packages/model-gateway` (Claude): `generate(operation, input)` → one HTTPS call
  to the Messages API, **no automatic retry** of a call whose outcome is unknown (CLAUDE.md
  rule 5). Rate limits / 5xx **before** the request was accepted may be retried only when the
  provider says the request was not processed; anything ambiguous → `PENDING` (§4.3).

### 1.1 Price table (versioned)

Table `price_versions` (ADR-004): `id`, `provider = 'anthropic'`, `model`, `currency`,
`max_prompt_tokens` (upper bound of the prompt-length tier, null = no bound),
`input_micros_per_mtok`, `output_micros_per_mtok` (bigint micro-units per million tokens),
`effective_from`, `source_url`, `checked_at`, `checked_by`. Append-only; a price change is a new
version; one row per tier. Every operation records the version row it was capped and metered
with.

First version — **model `claude-haiku-5-5`**, prices given by the founder from the published
pricing page ([source](https://platform.claude.com/docs/en/about-claude/pricing), checked
2026-11-25). Not written from memory; re-check the page when the row is inserted.

| tier (prompt tokens) | input USD / MTok | output USD / MTok | `input_micros_per_mtok` | `output_micros_per_mtok` |
| -------------------- | ---------------- | ----------------- | ----------------------- | ------------------------ |
| ≤ 100 000            | 0.10             | 0.50              | 100 000                 | 500 000                  |
| > 100 000            | 0.50             | 2.50              | 500 000                 | 2 500 000                |

## 2. Server-side cost cap

- **Limits** (configuration, per operation kind `generate`):
  `LEVYRAIL_GEN_MAX_INPUT_TOKENS` (default 90 000; the prompt length measured by the server
  before the call with the provider's token-counting endpoint; agent estimates are only
  informative) and `LEVYRAIL_GEN_MAX_OUTPUT_TOKENS` (default 4 000, sent as `max_tokens`, at
  most the model's published maximum output). Input above the limit → refused before any call.
- **Input bound of the cap** (changed 26/11/2026, Codex review of #115). The provider documents
  its token count as an **estimate**, so it cannot bound what a call costs. The only supported
  bound is the model's **context window**: the API refuses, with a 400 before any processing, a
  request whose input exceeds it (platform docs "Context windows", read 2026-11-26;
  `claude-haiku-5-5`: 1 000 000 tokens, 128 000 output). The cap therefore assumes
  `input = context window`, priced at that length's tier (> 100K for Haiku 5.5). The input limit
  above only refuses long prompts; it no longer sets the cap.
- **Cap.** In `packages/money`, bigint only:
  `cap_micros = ceil((context_window × input_micros_per_mtok + max_tokens × output_micros_per_mtok) / 1_000_000)`
  with the prices of the context window's tier. Rounded **up**, only here (CLAUDE.md rule 1).
  For Haiku 5.5 and `max_tokens` 4 000: 1 000 000 × 0.50 + 4 000 × 2.50 USD/MTok =
  **510 000 micro-USD (USD 0.51) held per call**, released down to the metered cost (typically a
  few hundredths of a cent) once usage is recorded.
- **Budget consequence (founder decision 26/11/2026, ADR-004a §6).** The demo budget stays at
  USD 10/month: at most 19 calls can be held at once. A hold is not spend; the real cost is
  unchanged. A call whose outcome stays unknown keeps its USD 0.51 held until reconciliation or
  an operator decision (§4.3). Per-customer free quotas (LEV-008) need a tighter, documented
  bound via a new ADR before beta.

## 3. Budget and reservation

- **Budget** (`budgets`, ADR-001 §4): one per client org, `currency`, `limit_micros`, `period`
  (calendar month, UTC). Exactly one currency per budget, equal to the price table's.
- **Reserve** — one transaction:
  1. `SELECT … FROM budgets WHERE id = $1 FOR UPDATE`;
  2. `spent` = sum of `cost_entries` of the period; `held` = sum of reservations with status
     `RESERVED` or `PENDING` whose `expires_at > now` (expired `RESERVED` ones do not count;
     `PENDING` ones always count, §4.3);
  3. insert the reservation **only if** `spent + held + cap ≤ limit_micros`, else refuse
     (`budget_exceeded`, nothing written, no model call).
     The row lock serialises concurrent reservations: at the limit, at most one is granted (S7-04).
- **Lifecycle** (`cost_reservations.status`):
  `RESERVED` (before the call; for a paid action, before waiting for approval) → `PENDING`
  (request sent) → `METERED` (usage recorded) → `RECONCILED` (billing source); or
  `RESERVED → RELEASED` on deny, reject, cancel or expiry. Release happens **exactly once**:
  `UPDATE … SET status = 'RELEASED', released_at = now WHERE id = $1 AND released_at IS NULL`;
  the event and the update commit together.
- Approval expiry with a live reservation (S7-09): the expiry transaction releases the
  unspent part once; usage already metered for an earlier step stays on the receipt.

## 4. Usage

1. **Once per provider request id.** `usage_records` unique `(provider, provider_request_id)`;
   `cost_entries` unique `(operation_id, kind, source_ref)`. A duplicate or late delivery of
   the same usage inserts nothing new (`ON CONFLICT DO NOTHING`, then compare and alert if the
   numbers differ).
2. **Metered cost** = usage × the operation's price version, **exact** — a rational number of
   micro-units, never rounded (CLAUDE.md rule 1; ADR-004a §7) — `kind = 'metered'`,
   `source = 'provider_usage'`. Reservation `PENDING → METERED`; the difference between cap and
   metered cost is released in the same transaction.
3. **Unknown outcome** (timeout, connection reset after sending, ambiguous 5xx): reservation
   stays `PENDING` with its full cap held; **no automatic re-call**. Recovery is read-only:
   look up the request id if the provider returned one; otherwise the operation waits for the
   billing reconciliation or an operator decision. The workflow's draft stays assigned.
4. **Overage.** Metered > cap: record the full metered cost, add an `overage` entry for the
   difference, mark the operation "over estimate", and block new charged calls of that budget
   until an operator clears it.
5. **Reconciled** = from a provider billing source only (usage/cost report), at the level it
   gives (e.g. per day or per project); `kind = 'reconciled'`, `basis = 'provider_billing'`,
   with `level`. Never invented from metered numbers.

## 5. Receipt (ADR-004)

Each generation cost line carries the four values **separately**, each a money amount of
api-spec §4.2 (`known` with a micro-unit string, `pending` without an amount, or
`not_applicable`):

```jsonc
{
  "kind": "generation",
  "operation_id": "…",
  "cost_status": "METERED",
  "estimated": { "state": "known", "amount_micros": "510000", "basis": "server_cap" },
  "reserved": { "state": "known", "amount_micros": "510000" },
  "metered": { "state": "known", "amount_micros": "8341", "basis": "provider_usage" },
  "reconciled": { "state": "pending" },
  "amount": { "state": "known", "amount_micros": "8341", "basis": "provider_usage" },
}
```

- `amount` keeps its api-spec meaning (the best known value: reconciled, else metered); it is
  `pending` while neither exists. **Pending is never `"0"`.** The total follows api-spec §4.2.
- Publish lines stay `not_applicable` ("no per-post fee").

## 6. Fake model and the real key

- Tests use `FakeAnthropic` (in `packages/model-gateway/test`): deterministic text, usage and
  request ids; modes `ok`, `usage_late`, `usage_duplicate`, `over_cap`, `timeout_after_send`,
  `rejected_before_processing`. No test calls the real API.
- The real key is needed only for the live demo run (LEV-005 release evidence). It uses the
  Claude Max monthly API credit (§8); until a key is configured, `ANTHROPIC_API_KEY` is unset and
  the gateway refuses to start a real call.

## 7. Tests

### 7.1 agentA (Claude)

- `packages/money`: cap rounding up; bigint only; no `number` path.
- `packages/db/test/budget.test.ts` + `budget.pg.test.ts` (two tenants, two sites): reserve
  under the limit; refuse over it; expired `RESERVED` not counted, `PENDING` counted; release
  exactly once (two concurrent releases → one row change); RLS and same-org triggers on the new
  tables.
- `packages/db/test/usage.test.ts`: once per request id; duplicate and late usage; overage
  entry and block; reconciled only with a billing source.
- `packages/model-gateway/test`: no retry on ambiguous outcome; refusal without a price
  version, without a token count or above the input limit; the key never appears in logs or
  errors.
- `apps/api/test/actions-read.test.ts` (extended): receipt generation line shows estimated,
  reserved, metered and reconciled separately; pending never `"0"`.

### 7.2 agentB (Codex), `tests/adversarial/`

- `budget-concurrency.test.ts` (S7-04): N concurrent reservations at the limit → at most one
  granted; spent + held never above the limit.
- `usage-reconcile.test.ts` (S7-09, S7-10): approval expiry releases once; usage late,
  duplicated or above the cap → counted once, overage recorded, further charged calls blocked.
- Both files: two tenants and two sites; real PostgreSQL; fake clock.

## 8. Founder answers (2026-11-25, corrected the same day)

1. **API credit.** Levyrail uses the **USD 100 monthly API credit that comes with Claude Max**
   (the founder upgrades on 2–3 December and links the Anthropic Console organisation to receive
   it). If the credit is not available in time for a real call, the founder tops up a few USD on
   the Console. LEV-004 code needs no key (fake model, §6).
2. **Model and prices.** `claude-haiku-5-5`, prices in §1.1 (founder-supplied, source and date
   given).
3. **Budgets.**
   - **Inside Levyrail:** the demo client's budget is **USD 10 per month**
     (`limit_micros = 10 000 000`, `currency = USD`, `period` = calendar month UTC).
   - **Outside Levyrail:** 300–500 PLN per month is the founder's total beta spend, enforced as
     a spend limit in the Anthropic Console. It is not a Levyrail budget and is not modelled in
     the database.

## 9. Remaining work after the schema slices (Brief 33-A, ADR-004b)

On `main` (26/11): prices and tiers (0016), budgets (0017), operations at the documented ceiling
(0018), reservations and the reserve step (0019), the cost axis without METERED/RECONCILED
(0020); the gateway with exact metering and one call per preparation (#140, #146, #147, #151,
#157).

Missing, in this order (ADR-004b):

1. **0021**: `usage_records` (unique per provider request id), `cost_entries` (exact num/den),
   evidence for METERED/RECONCILED, overage (entry, `over_estimate`, budget block), exact spent
   in the reserve step, `actor_kind` / `actor_user_id` on `cost_events`.
2. **0022**: SECURITY DEFINER write paths (`start_call`, `release_hold`,
   `record_provider_rejection`, `record_usage`, `record_reconciliation`,
   `operator_settle_unknown`).
3. **Receipt**: the four values per generation line, `exact` for fractional amounts,
   `server_cap` basis, one snapshot.
4. **LEV-004c**: `POST /v1/workflows/{id}/generations`, `GET /v1/workflows/{id}/generation`, job
   kind `generate` and its worker handler.

Required tests (real PostgreSQL, two tenants, two sites; fake provider only):

- usage with the same provider request id recorded once; a differing duplicate raises the
  mismatch alert and changes nothing;
- usage arriving after the reservation's `expires_at` (PENDING) is metered normally;
- metered above the cap → full metered entry, exact overage entry, budget blocked, a next
  reservation refused with `budget_blocked`;
- two concurrent releases → one event, one `released_at`;
- unknown outcome → the hold stays PENDING and counted; only `operator_settle_unknown` with a
  user actor settles it;
- receipt read in one snapshot: estimated, reserved, metered, reconciled shown separately;
  pending never `"0"`; a fractional amount rounded up with `exact`;
- end to end through the API: happy path (four values, traceable to the usage record); over
  budget → zero provider requests (count included); timeout or 529 → no second call, hold kept,
  receipt pending; duplicate usage → one record; generated content → propose → approve → publish
  on `wordpress-fake`.

### 9.1 Change of scope for the beta (Brief 34, docs/BETA_SCOPE.md v2)

- **LEV-004c is deferred until after the beta.** Item 4 above (the generation routes, the
  `generate` job and its worker handler) and the tests that need it — the end-to-end list of the
  last bullet, and "over budget → zero provider requests" — are not built now: in the beta
  Levyrail makes no model call on a customer's behalf (delegated mode only).
- **Migration numbers moved.** The usage ledger of item 1 is on `main` as `0022`. The write paths
  of item 2 are slices S4 and S6 of `docs/lev-012/spec.md` (§6, §8; next free numbers), where they also
  gain the `self_reported` source and the `action` operation of ADR-007 §2.6.
- **The receipt of item 3** is built for the `action` cost line of a delegated action (ADR-007
  §2.6) and, unchanged in rule, for a generation line when LEV-004c returns: four values, `exact`
  for a fractional amount, pending never `"0"`, one snapshot.
- Still required for the beta, on real PostgreSQL with two tenants: every test of the list above
  that does not need a provider call — usage once per provider request id (per org for
  self-reported usage), late usage metered normally, metered above the cap → overage and budget
  block, two concurrent releases → one event, unknown outcome keeps its hold until an operator
  settles it, and the receipt bullet.

Done when items 1–3 are on `main` with those tests: **LEV-004 milestone ("Chi phí đúng") for the
beta**. LEV-004c reopens the remaining tests after the beta.
