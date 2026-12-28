# ADR-007 — Execution modes: managed and delegated

- Status: **Accepted** (Brief 34 A0, founder approval of 29/11/2026)
- Date: 2026-11-29
- Ticket: LEV-012, LEV-013 · F-IDs: F01, F02, F03, F04, F05
- Amends: ADR-001 §3 (execution transitions; `evidence_level`; verification needs `SUCCEEDED`), ADR-001 §4 (`jobs.kind`,
  `model_operations`, `usage_records`), ADR-001a §1 and §3 (evidence at commit for a delegated
  action), ADR-001c §1 (one more operator exit from `UNKNOWN`, delegated only), ADR-004 §1 and
  ADR-004b §1, §2, §4 (self-reported cost, two new `basis` values), `docs/lev-002/api-spec.md`
  §2 and §4 (new routes and receipt fields; public shapes belong to C3, LEV-014)
- Read with: ADR-006 (generic actions, adapters), ADR-008 (policy, kill switch)

## 1. Context

Until now Levyrail executed every action itself (the worker publishes to WordPress). The beta
gives customers **delegated mode only** (docs/BETA_SCOPE.md §1.3): the customer's agent
executes; Levyrail holds no customer funds, passwords or tokens and makes no model call for a
customer. Managed mode stays for the internal demo.

A delegated action is executed outside Levyrail, so Levyrail cannot see the mutating call. The
contract below keeps the four failures impossible all the same: no double execution that
Levyrail enabled, no cross-tenant read, no budget exceeded silently, no approval bypassed.

## 2. Decision

### 2.1 Two fields, in the schema and on the receipt from the first version

| Field            | Values                                        | Where                                                                                    |
| ---------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `execution_mode` | `managed`, `delegated`                        | `actions` (immutable, set at propose, inside the snapshot of a generic action), receipt. |
| `evidence_level` | null, `self_reported`, `observed`, `verified` | `actions` (written only by the database, §2.8), every action status answer, receipt.     |

- Existing rows are `managed` (constant column default at migration, no row rewritten).
- A customer API key can propose only `delegated` actions. `managed` needs an adapter with the
  `execute` capability (ADR-006 §2.3) and is refused for every org that is not enabled for the
  internal demo (a server-side setting from the environment, never a request field).

### 2.2 The delegated flow

| Step                      | Who             | What happens (each row is one transaction)                                                                                                                                                                                                                                                   |
| ------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Propose                | agent → API     | Kill switch check (ADR-008). Adapter `prepare` and `estimate`. Policy decision (ADR-008). **Budget hold for the estimate** (the reserve step of ADR-004a §2). Action, snapshot, policy decision, hold and the `expire` job commit together. Over budget or blocked → `409`, nothing written. |
| 2. Decision               | policy or human | `ALLOW` → `AUTHORIZED` at once. `REQUIRE_APPROVAL` → `PENDING` until a user approves the displayed snapshot hash (unchanged from LEV-002). `DENY`, reject, cancel, expiry → final; the hold is released exactly once in the same transaction.                                                |
| 3. Execution token        | agent → API     | §2.3. Execution `NOT_STARTED → DISPATCHING`; the hold goes `RESERVED → PENDING`.                                                                                                                                                                                                             |
| 4. Execute                | customer        | Outside Levyrail. Levyrail sends nothing.                                                                                                                                                                                                                                                    |
| 5. Result report          | agent → API     | §2.5. Execution outcome, reported cost (§2.6), then a `verify` job when the adapter has a verification plan.                                                                                                                                                                                 |
| 6. Verification           | worker          | Independent reads only (ADR-006 §2.6). `VERIFIED` only with stored evidence.                                                                                                                                                                                                                 |
| 7. Settlement and receipt | API             | Cost axis `PENDING → METERED` from the report. Receipt read in one snapshot, with `execution_mode`, `evidence_level` and the policy version.                                                                                                                                                 |

A delegated action never has a `dispatch` job, a `publish_attempts` row or the `QUEUED` state.

### 2.3 Execution token

The token is Levyrail's **attempt record** for an execution it does not perform (rule 5: the
attempt is recorded before the call).

- **Issued by** `POST /v1/actions/{id}/execution-token` (agent key of the action's own agent,
  scope `actions:write`, `Idempotency-Key` required), in one transaction that locks the action
  and requires **all** of:
  1. no kill switch covers the request (ADR-008 §2.5);
  2. `execution_mode = delegated`, authorization `AUTHORIZED`, `now < expires_at`;
  3. execution `NOT_STARTED`;
  4. no token row exists for the action;
  5. the hold can start: cost `RESERVED → PENDING` (`start_call` of ADR-004b §2: hold still
     live, budget not blocked).
- **Written together** (rule 3): the `execution_tokens` row, the event
  `NOT_STARTED → DISPATCHING` (source `token`), the cost event `RESERVED → PENDING`, and a
  `token_expiry` job with `run_after = expires_at` of the token.
- **Bound to** `action_id`, the approved `snapshot_hash`, the tenant (`org_id`), the
  reservation, the issuing API key, and an expiry.
- **Lifetime.** At most 600 seconds (default; `LEVYRAIL_EXECUTION_TOKEN_TTL_SECONDS` may only
  lower it; a request may ask for less). Valid while `now < expires_at`, on the database clock.
- **Format.** `lrx1.<kid>.<token_id>.<expires_at as Unix seconds>.<mac>`, where `mac` is
  HMAC-SHA-256 with the key named `kid` over the fixed string
  `lrx1|kid|token_id|action_id|org_id|snapshot_hash|reservation_id|expires_at`. Keys come from
  the environment only (`LEVYRAIL_TOKEN_KEYS`, `LEVYRAIL_TOKEN_ACTIVE_KID`; at least 32 random
  bytes each). **Rotation:** add a key, make it active, and keep the old one configured for at
  least the maximum lifetime; API and worker refuse to start without the active key.
- **The server stores only `sha256(token)`** and the `kid`, never the token.
- **Single use.** A token is consumed by the one result report it authorises (§2.5).
- **One token per action, ever** (`UNIQUE (action_id)`). There is no second token: not while one
  is live, not while execution is `UNKNOWN`, and not after `FAILED` either. **A retry is a new
  proposal** (new `action_id`, policy, hold and approval). This is stricter than "retry only
  after a recorded `FAILED`" and makes the race trivial: two concurrent requests → one row.
- **Replay.** The same `Idempotency-Key` returns the original answer, the same token included:
  the server recomputes it from the stored row and the key (it is never a second token). Any
  other key → `409 token_already_issued`. A lost response therefore does not strand the action.
- **Wrong token.** A token that is malformed, has a bad MAC, or belongs to another action or
  another tenant gets the same generic `404` as an unknown action, byte for byte.

### 2.4 Expiry, revocation and `UNKNOWN`

- **Token expired with no report → execution `UNKNOWN`** (reason `token_expired`): the customer
  may have executed. The `token_expiry` job does this in one transaction (no network). A
  revoked token (kill switch, ADR-008 §2.5) is treated the same way (reason `token_revoked`).
- At commit, a delegated action that is `DISPATCHING` must have a runnable `token_expiry` job
  (deferred constraint, the mirror of ADR-001a §1 for `dispatch`). No delegated action can stay
  `DISPATCHING` for ever.
- **The hold of a delegated action is made by the propose transaction, not by a constraint**
  (issue #300, option b). `proposeGenericAction` writes the action, its cost operation and the
  reservation in one transaction; a refused hold writes nothing
  (`apps/api/test/delegated-propose.test.ts`, "budget refusals write nothing"). The database does
  not itself refuse a delegated action without a hold: an action written any other way has no
  operation for `start_call`, so no execution token is ever issued for it (§2.3) and it cannot
  execute. The reverse direction is enforced by migration 0033: no `RESERVED` hold outlives an
  action that ended before execution.
- **Leaving `UNKNOWN`** follows ADR-001c §1, with one addition for delegated actions:
  1. **Levyrail observes the effect.** `observe_result` returns `present` for the approved
     snapshot → `UNKNOWN → SUCCEEDED`, source `reconcile`, then `verify`. Observation runs
     read-only on the ADR-001c schedule (at once, then 1, 5, 15, 60, 240 minutes) when the
     adapter has the `observe` capability. `not_seen` and `inconclusive` change nothing.
  2. **A recorded operator decision** by a user of the action's own org, with a non-blank note:
     `UNKNOWN → FAILED` (`confirmed_not_written`, as today) or — **new, delegated only** —
     `UNKNOWN → SUCCEEDED` (`confirmed_executed`). Source `operator`, actor the user.
- Nothing else leaves `UNKNOWN`: not a late report, not a timer, not a new token.

### 2.5 Result report

`POST /v1/actions/{id}/result` (same agent key and scope, `Idempotency-Key` required). Body:
the execution token, `outcome` (`succeeded` | `failed` | `unknown`), optional
`external_action_id`, and `cost` (§2.6). **The endpoint is never closed by a kill switch**, so
the ledger stays right.

Order of checks (idempotency before business rules):

1. Key → org and agent. Action not visible, not this agent's, or token not this action's →
   generic `404`.
2. A report already exists for the action:
   - same `Idempotency-Key` and same body fingerprint → the stored answer;
   - same key, other body → `409 idempotency_key_mismatch`;
   - another key → `409 result_already_reported` (a token is used once).
3. Otherwise, in one transaction under the action lock, insert the `execution_reports` row
   (`UNIQUE (action_id)`), mark the token redeemed, and:

| Case                                                        | Execution axis                                                                                                                               | `late` |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Token live, `succeeded`                                     | `DISPATCHING → SUCCEEDED`, source `report`; `verify` job if a plan exists                                                                    | false  |
| Token live, `failed` (the customer states it did not apply) | `DISPATCHING → FAILED`, source `report`. Final; a retry is a new proposal                                                                    | false  |
| Token live, `unknown`                                       | `DISPATCHING → UNKNOWN`, source `report`. Stays `UNKNOWN` (§2.4)                                                                             | false  |
| Token expired or revoked, any outcome                       | Goes to, or stays, `UNKNOWN`. **The report is stored and its cost recorded**, and an observation is queued if the adapter can observe (§2.4) | true   |

- Two identical reports sent at the same time produce one report row and one event: the
  second waits on the lock and is then answered by step 2.
- A late report is evidence of what the customer says, nothing more: it can never raise
  `evidence_level` above `self_reported` and never moves the execution axis by itself.

### 2.6 Cost reported by the customer

- **Hold.** Every delegated proposal carries an estimate (ADR-006 §2.2): integer micro-units in
  the budget's currency; `"0"` is allowed and explicit. No budget for that currency, or a
  different currency → refused at propose (`422`; nothing is converted). The hold is one cost
  operation per action: `model_operations` gains `kind = 'action'` with `action_id` (the table
  keeps its name; provider, model, price version and token limits apply to `generate` only),
  with its reservation equal to the estimate.
- **Report.** `cost` is either `{ "state": "unknown" }` (the hold stays `PENDING`, the receipt
  shows pending — never 0) or `{ "state": "reported", "items": [...] }`, at most 50 items, each
  `provider_id`, `provider_request_id`, `amount_micros` (integer string, same currency) and an
  optional bounded `usage` object kept as information. An empty list is the customer stating
  that the action cost nothing.
- **Once per provider request id (rule 7).** A self-reported usage record is unique on
  `(org_id, provider_id, provider_request_id)`. The existing global uniqueness stays for usage
  that Levyrail measured itself; self-reported ids are scoped to the org so that one tenant can
  neither block nor probe another tenant's ids. An item whose id the org already recorded is
  **not counted again**: it is listed as `duplicate` in the answer and on the receipt.
- **Settlement** in the report's transaction, through `record_usage` with source
  `self_reported` (migration 0025): usage rows, one `metered` cost entry per new item, the cost
  event `PENDING → METERED`. Its evidence is the report row of the same transaction (amends
  ADR-004b §1, which requires provider usage). For an `action` operation, metered = the sum of
  its metered entries.
- **Above the reservation** (exact comparison): the full amount is recorded, an `overage` entry
  holds the difference, and **the budget is blocked** (`blocked_reason = 'overage'`), all in the
  same transaction (ADR-004b §1). A blocked budget refuses new holds and new tokens until an
  operator clears it. It never passes silently.
- **Receipt** (amends ADR-004 §1, ADR-004b §4). An `action` cost line has `estimated` (`basis`:
  `customer_estimate` or `server_cap`), `reserved`, `metered` (`basis`: **`customer_reported`**,
  shown as "khách tự khai" / "self-reported by the customer") and `reconciled`
  (`not_applicable`: no billing source). A customer figure is never labelled `provider_usage`.

**Amendment of 27/12/2026 (C-4, R5-5, R3-7): a provider request id held by another operation of the org.**

**Problem.** The unique key of a self-reported usage record is `(org_id, provider_id, provider_request_id)` and names no operation, so a report of another operation of the org could settle this operation's cost on a row that is not its own (C-4, hard rule 7).

**Decision.**

1. **Same operation:** unchanged. The same id twice in one report is `duplicate`, counted once; a second report of an operation that has already reported is refused (`hold_not_pending`), as before.

2. **The first row belongs to another operation of the org:** the item is **not metered**. The reporting operation's reservation **stays `PENDING`** with its full hold (pending cost is never shown as 0), and a cost alert `usage_held_elsewhere` is written in the same transaction with the provider id, the id, the reported amount (as information only) and both operation ids. A second report by that operation is refused as already reported (`hold_not_pending`); the hold stays held and no second alert is written.

3. **The word of the item's answer stays `duplicate`** (closed enum in the contract and in every released SDK; a new word would make a strict client reject the answer). The answer carries one **optional** field `held_by_other_operation: true` on that item, additive in the contract and OpenAPI (C3 line, no version change). The action's receipt shows its cost as pending, with the words "its cost waits for an operator" (C9's words, not here).

4. **Blocking the budget:** a held item **does not block the budget by itself.** Its full hold still counts in `spent + held`, so the budget stays conservative. An overage of the report's **other** items still blocks, as today. Blocking on every held report would let any co-tenant agent stop the whole org by reporting an id first.

5. **The operator's settlement of such a hold** is the two paths of ADR-004b §3, unchanged: `charged_at_cap` meters the cap, `not_charged` releases the hold. **Neither path meters the amount of the alert.** Metering that amount, or an owner route that settles a hold and clears a block (C-5), is a **new** settlement path and needs its own ADR line first.

6. **Tenant scope:** the check compares operations of the **same org** only; another org's report with the same id is `recorded` for that org, as before (acceptance test 10).

**Acceptance (two orgs, two agents each).** (a) Agent 2 reports `0` for `rid`, agent 1 reports `900000` for `rid`: the answer is `duplicate` with `held_by_other_operation: true`, agent 1's reservation is `PENDING`, `usage_held_elsewhere` exists, the next proposal sees the hold. (b) Agent 1 reports again: refused as already reported, still held, no second alert. (c) Agent 2 reports `rid` twice in one report: `duplicate` without the field, counted once. (d) Org B reports `rid`: `recorded`. (e) A held item and an overage item in one report: the overage blocks, the held one adds no entry. (f) `not_charged` on agent 1's operation releases the hold; `charged_at_cap` meters the cap and never the alert's amount.

**Rejected.** A new item word `held_elsewhere` (breaks strict clients). Metering the second report on the first row (the bug). Blocking the budget on every held report (a co-tenant can stop the org at will). Making the id unique per operation (it would count one real provider charge twice).

### 2.7 Budget check

`check_budget` (the MCP tool and its REST route) is a read: limit, spent, held, available and
whether the budget is blocked, for the key's org, in one snapshot. It holds nothing and
promises nothing; only the propose step reserves.

### 2.8 `evidence_level`

One value per action, derived by the database (event and report triggers), never written by
application code:

| Value           | Rule (first that applies)                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------ |
| `verified`      | Verification is `VERIFIED` **and execution is `SUCCEEDED`** (stored evidence from an independent read, rule 6).    |
| `observed`      | Execution is `SUCCEEDED` or `FAILED` and that outcome came from Levyrail itself: source `dispatch` or `reconcile`. |
| `self_reported` | A customer report or an operator decision exists.                                                                  |
| null            | None of the above (nothing executed yet, or `UNKNOWN` with no report).                                             |

- `verified` is a statement about an executed effect. An action that has not executed, or whose
  execution is `UNKNOWN` or `FAILED`, is never `verified`, whatever its verification status
  (C4 review of #183).
- **The verification axis itself has the same precondition** (issue #193, founder decision of
  29/11/2026; amends ADR-001c §3 "execution and verification stay independent" and the
  verification transitions of ADR-001 §3): the database accepts a verification event only while
  the action's execution is `SUCCEEDED`. Before that the event is refused, whoever inserts it,
  so `verification_status` stays `NOT_CHECKED` for an action that never executed. The axes stay
  independent in the other sense: a verification event never changes the execution status, and
  an execution event never changes the verification status. The worker already queues a `verify`
  job only after `SUCCEEDED`, so no legitimate path changes.
- It follows the verification axis down as well as up: a later re-verify that fails removes
  `verified`.
- It is independent of the execution status: `SUCCEEDED` + `self_reported` means "the customer
  says it succeeded".
- Existing managed rows are filled by the migration from their events (`actions` is the mutable
  projection of the event log; the events themselves are not touched).

## 3. Rejected

- **Trust the report and skip the token.** Nothing would bind an execution to the approved
  snapshot, and a second execution could not be told from the first.
- **A new token after expiry.** The first execution may have happened (rule 5).
- **A late `succeeded` report moves `UNKNOWN → SUCCEEDED`.** The state was already recorded as
  unknown; the same statement from the same party after the deadline is not new evidence.
- **Random opaque token, returned once.** A lost HTTP response would leave the action
  `DISPATCHING` with a token nobody holds, ending in `UNKNOWN` for an action that never ran.
- **A JWT carrying the claims.** It would put tenant and action ids in a bearer string and
  tempt a stateless check; the row is the authority (single use, revocation).
- **Global uniqueness of self-reported request ids.** A cross-tenant oracle and a way to block
  another tenant's report.
- **No hold when the customer gives no estimate.** The budget would be checked after the money
  is spent.
- **A separate cost ledger for delegated actions.** Two definitions of "spent" for one budget.

## 4. Effect on the hard rules

| Rule                 | Effect                                                                                                                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 (money)            | Estimates and reported amounts are integer micro-unit strings; comparisons exact; no conversion.                                                                                             |
| 2, 16 (tenant)       | Org and agent come from the API key. The token never authenticates alone and never selects a tenant; a foreign token is the generic 404. New tables: RLS, same-org checks, two-tenant tests. |
| 3 (events)           | Token, execution event, cost event and expiry job commit together; so do report, outcome event, usage, cost entries and jobs.                                                                |
| 4 (approval binding) | The token is bound to the approved snapshot hash; `execution_mode` and the estimate are inside the snapshot.                                                                                 |
| 5 (no resend)        | One token per action, ever. Expiry or revocation without a report is `UNKNOWN`. Exits only by observation or a recorded operator decision.                                                   |
| 6 (verified)         | A report is `self_reported`. `verified` only from the verification axis. `observed` only from Levyrail's own execution or read.                                                              |
| 7 (cost values)      | Four values on an `action` line; `customer_estimate` and `customer_reported` named as such; pending never 0; once per provider request id within the org.                                    |

## 5. Acceptance tests

Real PostgreSQL, two tenants and two sites; the API tests run against the routes of A5.

1. Token used twice: same key and body → the stored answer; another key → `409`; same key, other
   body → `409`.
2. A token of another action, and a token of another tenant, → the generic `404`, byte for byte
   equal to an unknown action.
3. Two concurrent token requests with different keys → exactly one token row, one
   `DISPATCHING` event, one `PENDING` cost event; the other gets `409`.
4. Replay of the token request with the same key → the same token string; the database holds
   only its hash.
5. Token expired with no report → `UNKNOWN` (`token_expired`) by the worker; a token request
   after that → `409`; no path issues a second token (also tried after `FAILED`).
6. Late report → stored, `late = true`, cost recorded, execution still `UNKNOWN`,
   `evidence_level = self_reported`.
7. Two identical reports at the same time → one report row, one execution event.
8. Report `unknown` → `UNKNOWN`, hold still `PENDING`, receipt cost pending (not `"0"`).
9. Reported cost above the reservation → full metered entry, exact overage entry, budget
   blocked; the next propose and the next token request for that budget are refused.
10. The same `provider_request_id` reported for two actions of one org → counted once, second
    listed as `duplicate`; the same id reported by another tenant → recorded for that tenant,
    and neither tenant learns of the other.
11. Budget at the limit: two concurrent proposals whose estimates fit only once → one hold.
    Hold expired or budget blocked → no token.
12. Deny, reject, cancel and expiry before a token → the hold is released exactly once.
13. A delegated action never gets a `dispatch` job or a `publish_attempts` row; a managed action
    never gets a token. A customer key proposing `managed` is refused.
14. `evidence_level`: self-reported success → `self_reported`; after `VERIFIED` → `verified`;
    after a failing re-verify → back to `self_reported`; managed WordPress success before
    verification → `observed`.
15. Operator `UNKNOWN → SUCCEEDED` is accepted only for a delegated action, from a user of the
    same org (a user of the parent agency and of a sibling org are refused), with a note.
16. Rotation: a token issued under the old key is accepted while that key is configured;
    start-up fails without the active key.

## 6. Expected migrations

> The numbers below are the brief's. `docs/lev-012/spec.md` §1 splits the work into five
> migrations (0024 generic actions, 0025 policies, 0026 kill switch, 0027 execution tokens and
> reports, 0028 cost write paths); that table is the reference for which migration carries what.

**0024** (with ADR-006 and ADR-008):

- `actions`: `execution_mode` (constant default `managed` for existing rows), `evidence_level`
  (nullable; filled for existing rows from their events), `api_key_id` (nullable; ADR-008 §2.5).
- `execution_tokens`: `id`, `org_id`, `action_id` (unique), `api_key_id`, `snapshot_hash`,
  `reservation_id`, `kid`, `token_hash` (unique, sha256), `idempotency_key`, `issued_at`,
  `expires_at`, `redeemed_at`, `revoked_at`. Insert-only for the app; `redeemed_at` and
  `revoked_at` are each set once, only by guarded functions. RLS, same-org checks on every
  reference, two-tenant tests.
- `execution_reports` (append-only): `id`, `org_id`, `action_id` (unique), `token_id`,
  `idempotency_key`, `fingerprint`, `outcome`, `external_action_id`, `late`, `cost_state`,
  `reported_at`. RLS, same-org checks, two-tenant tests.
- `jobs.kind` gains `token_expiry` and `expire`; `apply_action_event` gains
  `NOT_STARTED → DISPATCHING` (delegated, source `token`, token row required at commit),
  refuses `QUEUED` for delegated actions, accepts source `report` for a delegated outcome and
  the operator exit of §2.4; the deferred constraint of §2.4.

**0025** (cost write paths, ADR-004b §2, with this ADR's additions):

- `model_operations`: `kind = 'action'`, `action_id` (unique when set), model columns nullable
  for that kind, cap ≥ 0 for that kind.
- `usage_records`: `source` (`provider` | `self_reported`), `provider_id` reuse of `provider`,
  token counts nullable and `amount_micros` set for `self_reported`; uniqueness per org for
  `self_reported`; more than one record per `action` operation.
- `record_usage` with the `self_reported` source and the report as evidence; exact spent.

Both are forward-only once rows of the new kinds exist.
